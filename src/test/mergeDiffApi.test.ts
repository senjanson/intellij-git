// Checks of the public src/merge/diff API glue (not a port of an IntelliJ test).
import { describe, expect, it } from "vitest";
import {
  compareThreesideInner, createLineOffsets, getEndLine, getLineMergeType, getLinesContent, getMergeChangeInnerChunks,
  getStartLine, mergeLines, tryResolveConflict,
} from "@/merge/diff";

function classify(left: string, base: string, right: string) {
  const texts: [string, string, string] = [left, base, right];
  const offsets = [createLineOffsets(left), createLineOffsets(base), createLineOffsets(right)] as const;
  return mergeLines(left, base, right).map((fragment) => ({
    fragment,
    type: getLineMergeType(fragment, texts, offsets, "DEFAULT"),
  }));
}

describe("merge diff public API", () => {
  it("getLinesContent follows DiffRangeUtil: no trailing '\\n' unless asked", () => {
    const text = "a\nb\n";
    const offsets = createLineOffsets(text);
    expect(offsets.lineCount).toBe(3);
    expect(getLinesContent(text, offsets, 0, 2)).toBe("a\nb");
    expect(getLinesContent(text, offsets, 0, 2, true)).toBe("a\nb\n");
    expect(getLinesContent(text, offsets, 2, 3, true)).toBe("");
    expect(getLinesContent(text, offsets, 3, 3)).toBe("");
  });

  it("classifies one-sided, equal and conflicting changes", () => {
    const [leftOnly] = classify("a\nL\nc\n", "a\nb\nc\n", "a\nb\nc\n");
    expect([getStartLine(leftOnly.fragment, "BASE"), getEndLine(leftOnly.fragment, "BASE")]).toEqual([1, 2]);
    expect(leftOnly.type.type).toBe("MODIFIED");
    expect(leftOnly.type.isChange("LEFT")).toBe(true);
    expect(leftOnly.type.isChange("RIGHT")).toBe(false);
    expect(leftOnly.type.resolutionStrategy).toBe("DEFAULT");

    const [deleted] = classify("a\nc\n", "a\nb\nc\n", "a\nc\n");
    expect(deleted.type.type).toBe("DELETED");
    expect(deleted.type.isChange("LEFT") && deleted.type.isChange("RIGHT")).toBe(true);

    const [inserted] = classify("a\nn\nc\n", "a\nc\n", "a\nc\n");
    expect(inserted.type.type).toBe("INSERTED");

    const [conflict] = classify("x Y x\n", "x x x\n", "x Z x\n");
    expect(conflict.type.type).toBe("CONFLICT");
    expect(conflict.type.canBeResolved()).toBe(false);

    const [resolvable] = classify("x Y x x\n", "x x x\n", "x x Z x\n");
    expect(resolvable.type.type).toBe("CONFLICT");
    expect(resolvable.type.resolutionStrategy).toBe("TEXT");
    expect(tryResolveConflict("x Y x x", "x x x", "x x Z x")).toBe("x Y x Z x");
  });

  it("computes word-level inner differences of a conflict like MergeThreesideViewer", () => {
    const texts: [string, string, string] = ["int a = 1;\n", "int a = 0;\n", "long a = 0;\n"];
    const offsets = [createLineOffsets(texts[0]), createLineOffsets(texts[1]), createLineOffsets(texts[2])] as const;
    const [fragment] = mergeLines(...texts);
    const type = getLineMergeType(fragment, texts, offsets, "DEFAULT");
    expect(type.type).toBe("CONFLICT");

    const chunks = getMergeChangeInnerChunks(fragment, type, texts, offsets);
    expect(chunks).toEqual(["int a = 1;", "int a = 0;", "long a = 0;"]);

    const inner = compareThreesideInner(chunks, "DEFAULT")!;
    expect(inner.left).toEqual([{ startOffset: 8, endOffset: 9 }]);
    expect(inner.right).toEqual([{ startOffset: 0, endOffset: 4 }]);
    expect(inner.base).toEqual([{ startOffset: 8, endOffset: 9 }, { startOffset: 0, endOffset: 3 }]);
  });

  it("returns no inner differences when only one side is present", () => {
    expect(compareThreesideInner([null, null, "x"])).toBeNull();
    expect(compareThreesideInner([null, null, null])).toBeNull();
  });
});
