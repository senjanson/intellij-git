import { describe, expect, it } from "vitest";
import { refCandidates, splitRevision } from "../git/refArgs";

// D22-C I5: the pure parts of refArgs.

describe("D22-C I5: refArgs", () => {
  it("splitRevision ends the ref name at .., ~, ^, : or @{", () => {
    expect(splitRevision("--x")).toEqual({ ref: "--x", rest: "" });
    expect(splitRevision("--x~2")).toEqual({ ref: "--x", rest: "~2" });
    expect(splitRevision("--x..main")).toEqual({ ref: "--x", rest: "..main" });
    expect(splitRevision("--x^{commit}")).toEqual({ ref: "--x", rest: "^{commit}" });
    expect(splitRevision("-x:dir/a.txt")).toEqual({ ref: "-x", rest: ":dir/a.txt" });
    expect(splitRevision("-x@{upstream}")).toEqual({ ref: "-x", rest: "@{upstream}" });
  });

  it("refCandidates follows Git's ref_rev_parse_rules", () => {
    expect(refCandidates("-x")).toEqual(["refs/-x", "refs/tags/-x", "refs/heads/-x", "refs/remotes/-x", "refs/remotes/-x/HEAD"]);
  });
});

