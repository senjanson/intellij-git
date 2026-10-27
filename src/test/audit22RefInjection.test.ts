import { describe, expect, it } from "vitest";
import { execFileSync } from "child_process";
import * as fs from "fs";
import * as os from "os";
import * as path from "path";
import { GitService } from "../git/GitService";

// Audit 22: ref names from a remote are passed to Git as positional arguments without
// `--end-of-options`; a fetched tag whose name starts with "--" becomes an option.

const ENV = { ...process.env, GIT_CONFIG_GLOBAL: os.devNull, GIT_CONFIG_NOSYSTEM: "1", GIT_AUTHOR_NAME: "t", GIT_AUTHOR_EMAIL: "t@t", GIT_COMMITTER_NAME: "t", GIT_COMMITTER_EMAIL: "t@t" };
const git = (cwd: string, ...args: string[]) => execFileSync("git", args, { cwd, encoding: "utf8", env: ENV }).trim();

function cloneWithEvilTag(victim: string): { clone: string; tag: string } {
  const base = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "audit22-ref-")));
  const upstream = path.join(base, "upstream");
  fs.mkdirSync(upstream);
  git(upstream, "init", "-q", "-b", "main");
  fs.writeFileSync(path.join(upstream, "a.txt"), "a\n");
  git(upstream, "add", ".");
  git(upstream, "commit", "-qm", "init");
  // A remote can hold any well-formed ref; `git tag` refuses a leading "-", update-ref (or a push) does not.
  const tag = `--output=${victim}`;
  git(upstream, "update-ref", `refs/tags/${tag}`, "HEAD");
  git(base, "clone", "-q", upstream, "clone");
  return { clone: path.join(base, "clone"), tag };
}

describe("audit22: a fetched tag named --output=<file> writes a file outside the repository", () => {
  it("is fetched by a plain clone and listed as a tag", async () => {
    const victim = path.join(fs.realpathSync(os.tmpdir()), `audit22-victim-${process.pid}-1.txt`);
    const { clone, tag } = cloneWithEvilTag(victim);
    const { tags } = await new GitService(clone).getBranches();
    console.log("tags listed by the plugin:", JSON.stringify(tags.map((t) => t.name)));
    expect(tags.map((t) => t.name)).toContain(tag);
  });

  it("Show Diff with Working Tree on the tag (BranchDiffPanel → compareWithWorkingTree)", async () => {
    const victim = path.join(fs.realpathSync(os.tmpdir()), `audit22-victim-${process.pid}-2.txt`);
    fs.writeFileSync(victim, "precious content outside the repository\n");
    const { clone, tag } = cloneWithEvilTag(victim);
    fs.writeFileSync(path.join(clone, "a.txt"), "changed\n");
    let error: unknown;
    const files = await new GitService(clone).compareWithWorkingTree(tag).catch((e) => { error = e; return undefined; });
    console.log("compareWithWorkingTree result:", JSON.stringify(files), "error:", String(error ?? ""));
    console.log("victim now:", JSON.stringify(fs.readFileSync(victim, "utf8")));
    expect(fs.readFileSync(victim, "utf8")).toBe("precious content outside the repository\n");
  });

  it("Log branch filter set to the tag (getLog → git log <tag>)", async () => {
    const victim = path.join(fs.realpathSync(os.tmpdir()), `audit22-victim-${process.pid}-3.txt`);
    fs.writeFileSync(victim, "precious content outside the repository\n");
    const { clone, tag } = cloneWithEvilTag(victim);
    const result = await new GitService(clone).getLog({ branch: [tag] }).catch((e) => String(e));
    console.log("getLog:", typeof result === "string" ? result : `${result.commits.length} commits`);
    console.log("victim now (first 120 chars):", JSON.stringify(fs.readFileSync(victim, "utf8").slice(0, 120)));
    expect(fs.readFileSync(victim, "utf8")).toBe("precious content outside the repository\n");
  });
});
