import { describe, expect, it } from "vitest";
import { execFileSync } from "child_process";
import * as fs from "fs";
import * as os from "os";
import * as path from "path";
import { rewritePatchPaths, strippedPath } from "../providers/applyPatch";
import { readPatchFiles } from "../git/patchFiles";

// C12: Apply Patch "Change Directory Paths" (ApplyPatchDifferentiatedDialog MapDirectory /
// StripUp / ZeroStrip / StripDown / ResetStrip): the patch's file paths are rewritten.

const patch = [
  "diff --git a/project/src/app.ts b/project/src/app.ts",
  "index 1111111..2222222 100644",
  "--- a/project/src/app.ts",
  "+++ b/project/src/app.ts",
  "@@ -1 +1 @@",
  "-old",
  "+new",
  "diff --git a/project/README.md b/project/README.md",
  "--- a/project/README.md",
  "+++ b/project/README.md",
  "@@ -1 +1 @@",
  "-readme",
  "+README",
  "",
].join("\n");

describe("strippedPath", () => {
  it("removes leading directories, keeps the file name, and puts the rest under a base", () => {
    expect(strippedPath("project/src/app.ts", 1, "")).toBe("src/app.ts");
    expect(strippedPath("project/src/app.ts", 9, "")).toBe("app.ts");
    expect(strippedPath("project/src/app.ts", 1, "lib")).toBe("lib/src/app.ts");
  });
});

describe("rewritePatchPaths", () => {
  it("rewrites the headers of the mapped files only", () => {
    const rewritten = rewritePatchPaths(patch, new Map([["project/src/app.ts", "src/app.ts"]]));
    expect(readPatchFiles(rewritten).map((file) => file.path)).toEqual(["src/app.ts", "project/README.md"]);
    expect(rewritten.toString()).toContain("diff --git a/src/app.ts b/src/app.ts\n");
    expect(rewritten.toString()).toContain("--- a/src/app.ts\n+++ b/src/app.ts\n@@ -1 +1 @@\n-old\n+new");
  });

  it("a stripped patch applies with git", () => {
    const repo = fs.mkdtempSync(path.join(os.tmpdir(), "c12-patch-"));
    const git = (...args: string[]) => execFileSync("git", args, { cwd: repo, encoding: "utf-8" });
    git("init", "-q");
    fs.mkdirSync(path.join(repo, "src"));
    fs.writeFileSync(path.join(repo, "src", "app.ts"), "old\n");
    const rewritten = rewritePatchPaths(patch, new Map([["project/src/app.ts", "src/app.ts"]]));
    const file = readPatchFiles(rewritten).find((candidate) => candidate.path === "src/app.ts")!;
    fs.writeFileSync(path.join(repo, "p.patch"), file.section.toString().replace(/^index .*\n/m, ""));
    git("apply", "p.patch");
    expect(fs.readFileSync(path.join(repo, "src", "app.ts"), "utf-8")).toBe("new\n");
    fs.rmSync(repo, { recursive: true, force: true });
  });
});
