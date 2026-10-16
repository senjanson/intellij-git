// Port of WordComparisonUtilTest.kt (intellij/platform/diff-impl/tests/testSrc/com/intellij/diff/comparison/):
// the 2-way by-word comparison (ByWordRt.compare) that DiffUtil.compareThreesideInner uses for merge highlighting.
import { describe, it } from "vitest";
import { chFace, chGun, chMan, chSmile, del, ins, linesInner, mod, useDiffIterableVerification, words } from "./mergeDiffTestBase";

describe("WordComparisonUtilTest", () => {
  useDiffIterableVerification();

  it("testSimpleCases", () => {
    linesInner((b) => {
      b.t("x z", "y z");
      b.t("-  ", "-  ").default();
      b.testAll();
    });

    linesInner((b) => {
      b.t("x z", "y z");
      b.t("-  ", "-  ").default();
      b.testAll();
    });

    linesInner((b) => {
      b.t(" x z", "y z");
      b.t("--  ", "-  ").default();
      b.t(" -  ", "-  ").trim();
      b.testAll();
    });

    linesInner((b) => {
      b.t("x z ", "y z");
      b.t("-  -", "-  ").default();
      b.t("-   ", "-  ").trim();
      b.testAll();
    });

    linesInner((b) => {
      b.t("x z ", "y z");
      b.t("-  -", "-  ").default();
      b.t("-   ", "-  ").trim();
      b.testAll();
    });

    linesInner((b) => {
      b.t("x z", " y z ");
      b.t("-  ", "--  -").default();
      b.t("-  ", " -   ").trim();
      b.testAll();
    });

    linesInner((b) => {
      b.t("x y", "x z ");
      b.t("  -", "  --").default();
      b.t("  -", "  - ").trim();
      b.testAll();
    });

    linesInner((b) => {
      b.t("x,y", "x");
      b.t(" --", " ").default();
      b.testAll();
    });

    linesInner((b) => {
      b.t("x,y", "y");
      b.t("-- ", " ").default();
      b.testAll();
    });

    linesInner((b) => {
      b.t(".x=", ".!=");
      b.t(" - ", " - ").default();
      b.testAll();
    });

    linesInner((b) => {
      b.t("X xyz1 Z", "X xyz2 Z");
      b.t("  ----  ", "  ----  ").default();
      b.testAll();
    });
  });

  it("testPunctuation", () => {
    linesInner((b) => {
      b.t(" x.z.x ", "x..x");
      b.t("-  -  -", "    ").default();
      b.t("   -   ", "    ").trim();
      b.testAll();
    });

    linesInner((b) => {
      b.t("x..x", " x.z.x ");
      b.t("    ", "-  -  -").default();
      b.t("    ", "   -   ").trim();
      b.testAll();
    });

    linesInner((b) => {
      b.t("x ... z", "y ... z");
      b.t("-      ", "-      ").default();
      b.testAll();
    });

    linesInner((b) => {
      b.t("x ... z", "x ... y");
      b.t("      -", "      -").default();
      b.testAll();
    });

    linesInner((b) => {
      b.t("x ,... z", "x ... y");
      b.t("  -    -", "      -").default();
      b.testAll();
    });

    linesInner((b) => {
      b.t("x . , .. z", "x ... y");
      b.t("   ---   -", "      -").default();
      b.t("    -    -", "      -").ignore();
      b.testAll();
    });

    linesInner((b) => {
      b.t("x==y==z", "x====z");
      b.t("   -   ", "      ").default();
      b.testAll();
    });

    linesInner((b) => {
      b.t("x====z", "x==t==z");
      b.t("      ", "   -   ").default();
      b.testAll();
    });

    linesInner((b) => {
      b.t("X Y ) {_ A B C", "X Y Z ) {_ y B C ) {");
      b.t("         -    ", "   --      -    ----").default();
      b.t("         -    ", "    -      -     ---").ignore();
      b.testAll();
    });

    // TODO
    words((b) => {
      b.t("@Deprecated @NotNull", "@NotNull");
      b.t(" ------------       ", "        ").default();
      b.testAll();
    });

    // TODO
    words((b) => {
      b.t("@Deprecated_ @NotNull", "@NotNull");
      b.t(" -------------       ", "        ").default();
      b.testAll();
    });
  });

  it("testOldDiffBug", () => {
    linesInner((b) => {
      b.t("x'y'>", "x'>");
      b.t("  -- ", "   ").default();
      b.testAll();
    });

    linesInner((b) => {
      b.t("x'>", "x'y'>");
      b.t("   ", "  -- ").default();
      b.testAll();
    });

    linesInner((b) => {
      b.t("x'>", "x'y'>");
      b.t("   ", "  -- ").default();
      b.testAll();
    });

    linesInner((b) => {
      b.t("x'y'>", "x'>");
      b.t("  -- ", "   ").default();
      b.testAll();
    });
  });

  it("testWhitespaceOnlyChanges", () => {
    linesInner((b) => {
      b.t("x  =z", "x=  z");
      b.t(" --  ", "  -- ").default();
      b.testDefault();
      b.testTrim();
    });

    linesInner((b) => {
      b.t("x  =", "x=  z");
      b.t(" -- ", "  ---").default();
      b.t("    ", "    -").ignore();
      b.testAll();
    });
  });

  it("testNewlines", () => {
    linesInner((b) => {
      b.t(" x _ y _ z ", "x z");
      b.t("- ------  -", "   ").default();
      b.t("     -     ", "   ").trim();
      b.t("     -     ", "   ").ignore();
      b.testAll();
    });

    linesInner((b) => {
      b.t("x z", " x _ y _ z ");
      b.t("   ", "- ------  -").default();
      b.t("   ", "     -     ").trim();
      b.t("   ", "     -     ").ignore();
      b.testAll();
    });

    words((b) => {
      b.t("_i", "i_");
      b.t("- ", " -").default();
      b.t("  ", "  ").trim();
      b.testAll();
    });

    words((b) => {
      b.t("i_", "_i");
      b.t("- ", " -").default(); // TODO
      b.testAll();
    });

    words((b) => {
      b.t("x_y", "xy");
      b.t("   ", "  ").ignore();
      b.testIgnore();
    });

    words((b) => {
      b.t("A x_y B", "a xy b");
      b.t("-------", "------").ignore();
      b.testIgnore();
    });

    words((b) => {
      b.t("A xy B", "a xy b");
      b.t("-    -", "-    -").ignore();
      b.testIgnore();
    });

    words((b) => {
      b.t("A_B_", "X_");
      b.t("--- ", "- ").default();
      b.testAll();
    });
  });

  it("testFixedBugs", () => {
    linesInner((b) => {
      b.t(".! ", ".  y!");
      b.t("  -", " --- ").default();
      b.t("   ", " --- ").trim();
      b.t("   ", "   - ").ignore();
      b.testAll();
    });

    linesInner((b) => {
      b.t(" x n", " y_  x m");
      b.t("   -", "----   -").default();
      b.t("   -", " -     -").trim();
      b.t("   -", " -     -").ignore();
      b.testAll();
    });

    linesInner((b) => {
      b.t("x_", "x!  ");
      b.t(" -", " ---").default();
      b.t("  ", " -  ").trim();
      b.t("  ", " -  ").ignore();
      b.testAll();
    });
  });

  it("testInnerWhitespaces", () => {
    linesInner((b) => {
      b.t("<< x >>", "<.<>.>");
      b.t("  ---  ", " -  - ").default();
      b.t("   -   ", " -  - ").ignore();
      b.testAll();
    });

    linesInner((b) => {
      b.t("<< x >>", "y<<x>>y");
      b.t("  - -  ", "-     -").default();
      b.t("       ", "-     -").ignore();
      b.testAll();
    });

    linesInner((b) => {
      b.t("x .. z", "x y .. z");
      b.t("      ", " --     ").default();
      b.t("      ", "  -     ").ignore();
      b.testAll();
    });

    linesInner((b) => {
      b.t("  x..z", "x..y  ");
      b.t("--   -", "   ---").default();
      b.t("     -", "   -  ").trim();
      b.testAll();
    });

    linesInner((b) => {
      b.t(" x y x _ x z x ", "x x_x x");
      b.t("- --  - - --  -", "       ").default();
      b.t("  --      --   ", "       ").trim();
      b.t("   -       -   ", "       ").ignore();
      b.testAll();
    });
  });

  it("testAlgorithmSpecific", () => {
    // prefer words over punctuation
    linesInner((b) => {
      b.t("...x", "x...");
      b.t("--- ", " ---").default();
      b.testAll();
    });

    // prefer longer words sequences
    linesInner((b) => {
      b.t("x x y", "x y");
      b.t("--   ", "   ").default();
      b.t("-    ", "   ").ignore();
      b.testAll();
    });

    linesInner((b) => {
      b.t("y x x", "y x");
      b.t("   --", "   ").default();
      b.t("    -", "   ").ignore();
      b.testAll();
    });

    linesInner((b) => {
      b.t("A X A B", "A B");
      b.t("----   ", "   ").default();
      b.t("---    ", "   ").ignore();
      b.testAll();
    });

    // prefer less modified 'sentences'
    linesInner((b) => {
      b.t("A.X A.Z", "A.X A.Y A.Z");
      b.t("       ", "   ----    ").default();
      b.t("       ", "    ---    ").ignore();
      b.testAll();
    });

    linesInner((b) => {
      b.t("X.A Z.A", "X.A Y.A Z.A");
      b.t("       ", "   ----    ").default();
      b.t("       ", "    ---    ").ignore();
      b.testAll();
    });

    // prefer punctuation over whitespaces
    linesInner((b) => {
      b.t(".   ", "   .");
      b.t(" ---", "--- ").default();
      b.testDefault();
    });

    linesInner((b) => {
      b.t("A B_C D", "A_B C_D");
      b.t(" -  -- ", " - --  ").default();
      b.t(" -  -- ", "   --  ").trim();
      b.t("    -  ", "    -  ").ignore();
      b.testAll();
    });

    linesInner((b) => {
      b.t("B_C_D_", "X_Y_Z_");
      b.t("- - - ", "- - - ").default();
      b.testAll();
    });

    words((b) => {
      b.t("!x_!_z", "!_!_y z");
      b.t(" -    ", "    -- ").default();
      b.testDefault();
    });
  });

  it("test trailing punctuation", () => {
    linesInner((b) => {
      b.t("X = { };", "X = { _ };");
      b.t("        ", "     --   ").default();
      b.t("        ", "          ").trim();
      b.testAll();
    });

    // TODO
    linesInner((b) => {
      b.t("X = { };_", "X = { _ };_");
      b.t("      -- ", "       ----").default();
      b.t("      -- ", "        -- ").trim();
      b.testAll();
    });
  });

  it("test legacy cases from ByWordTest", () => {
    linesInner((b) => {
      b.t("abc def, 123", "ab def, 12");
      b.t("---      ---", "--      --").default();
      b.testAll();
    });

    linesInner((b) => {
      b.t(" a[xy]+1", ",a[]+1");
      b.t("-  --   ", "-     ").default();
      b.t("   --   ", "-     ").trim();
      b.testAll();
    });

    linesInner((b) => {
      b.t("0987_  a.g();_", "yyyy_");
      b.t("------------- ", "---- ").default();
      b.testAll();
    });

    linesInner((b) => {
      b.t("  abc_2222_", "    x = abc_zzzz_");
    //b.t("      ---- ", "--  ----    ---- ").legacy();
      b.t("      ---- ", " ------     ---- ").default();
      b.t("      ---- ", "    ---     ---- ").trim();
      b.testAll();
    });

    linesInner((b) => { // Idea58505
      b.t("   if (eventMerger!=null && !dataSelection.getValueIsAdjusting()) {", "   if (eventMerger!=null && (dataSelection==null || !dataSelection.getValueIsAdjusting())) {");
    //("                            -                                      " -
    // "                            -             ------------------------                       -  ").legacy()
      b.t("                                                                   ", "                           ------------------------                                      -  ").default();
      b.t("                                                                   ", "                            -----------------------                                      -  ").ignore();
      b.testAll();
    });

    linesInner((b) => { // Idea56428
      b.t("messageInsertStatement = connection.prepareStatement(\"INSERT INTO AUDIT (AUDIT_TYPE_ID, STATUS, SERVER_ID, INSTANCE_ID, REQUEST_ID) VALUES (?, ?, ?, ?, ?)\");", "messageInsertStatement = connection.prepareStatement(\"INSERT INTO AUDIT (AUDIT_TYPE_ID, CREATION_TIMESTAMP, STATUS, SERVER_ID, INSTANCE_ID, REQUEST_ID) VALUES (?, ?, ?, ?, ?, ?)\");").plainSource();
    //("                                                     .                                                                                                     .   " -
    // "                                                     .                                   --------------------                                                                 --- .   ").legacy()
      b.t("                                                     .                                                                                                     .   ", "                                                     .                                  --------------------                                                                  --- .   ").default();
      b.t("                                                     .                                                                                                     .   ", "                                                     .                                   -------------------                                                                  --- .   ").ignore();
      b.testAll();
    });

    linesInner((b) => {
      b.t("f(a, b);", "f(a,_  b);");
      b.t("        ", "    --    ").default();
      b.t("        ", "          ").trim();
      b.testAll();
    });

    linesInner((b) => {
      b.t(" o.f(a)", "o. f( b)");
      b.t("-    - ", "  -  -- ").default();
      b.t("     - ", "  -  -- ").trim();
      b.t("     - ", "      - ").ignore();
      b.testAll();
    });

    linesInner((b) => {
      b.t(" 123 ", "xyz");
      b.t(" --- ", "---").trim();
      b.testTrim();
    });
  });

  it("testEmptyRangePositions", () => {
    linesInner((b) => {
      b.t("x? y", "x y");
      b.t(" -  ", "   ").default();
      b.default(del(1, 1, 1));
      b.testAll();
    });

    linesInner((b) => {
      b.t("x ?y", "x y");
      b.t("  - ", "   ").default();
      b.default(del(2, 2, 1));
      b.testAll();
    });
  });

  it("testContinuousScript", () => {
    words((b) => {
      b.t("ABCD", "DABC");
      b.t("----", "----").default();
      b.testDefault();
    });

    words((b) => {
      b.t("汉语漢語", "語汉语漢");
      b.t("   -", "-   ").default();
      b.testDefault();
    });

    words((b) => {
      b.t("AB漢CD", "DA漢CD");
      b.t("--   ", "--   ").default();
      b.testDefault();
    });

    words((b) => {
      b.t("AB漢CD", "DA语CD");
      b.t("---  ", "---  ").default();
      b.testDefault();
    });

    words((b) => {
      b.t("a_c", "x_c").plainSource();
      b.t("---", "---").default();
      b.testDefault();
    });

    words((b) => {
      b.t("!_?", "!_+");
      b.t("  -", "  +").default();
      b.testDefault();
    });
  });

  it("testHighSurrogates", () => {
    words((b) => {
      b.t(`${chSmile}${chGun}${chMan}${chFace}`, `${chGun}${chMan}${chFace}${chSmile}`);
      b.t("--      ", "      --").default();
      b.testDefault();
    });

    words((b) => {
      b.t(chSmile, chGun);
      b.t("--", "--").default();
      b.testDefault();
    });

    words((b) => {
      b.t(chFace, chGun);
      b.t("--", "--").default();
      b.testDefault();
    });

    words((b) => {
      b.t(`${chSmile} `, ` ${chGun}`);
      b.t("---", "---").default();
      b.t("-- ", " --").trim();
      b.testAll();
    });

    words((b) => {
      b.t(`${chSmile}${chFace} ${chMan}`, ` ${chGun}${chFace}${chMan} `);
      b.t("--  -  ", "---    -").default();
      b.t("--  -  ", " --     ").trim();
      b.t("--     ", " --     ").ignore();
      b.testAll();
    });
  });
});
