import { describe, expect, it } from "vitest";
import { execFileSync } from "child_process";
import * as fs from "fs";
import * as os from "os";
import * as path from "path";
import { GitService } from "../git/GitService";
import { isViolation, scanGitCommandLines, type ArgFinding } from "./d22RefArgsScan";

// D22-C I5: refs, branch and tag names and typed revisions never reach Git where an option can
// stand; paths come after `--`.

/**
 * Arguments the scan cannot prove safe, with why they are. Matched by file, function and the
 * argument's text; an entry that no longer matches anything fails the test (it is stale).
 */
const ALLOWED: Array<{ file: string; where: string; arg: string; reason: string }> = [
  // D22 integration: RB moved the blob writes of writeIndexContent / _commitPartialChanges into _writeBlob.
  { file: "src/git/GitService.ts", where: "_writeBlob", arg: "blobFile", reason: "a file the extension creates: path.join(resolveGitDir(root), …), absolute" },
  { file: "src/git/GitService.ts", where: "_commitPartialChanges", arg: "commitArgs", reason: "both callers pass [\"commit\", \"-m\", message, …] or [\"commit\", `--fixup=amend:<hash>`] (options and option values)" },
  { file: "src/git/GitService.ts", where: "_applyPatch", arg: "extraArgs", reason: "every caller passes literal options ([\"--cached\"], [\"--cached\", \"--reverse\"], [\"--reverse\"])" },
  { file: "src/git/GitService.ts", where: "_applyPatch", arg: "tmpFile", reason: "a file the extension creates in the Git directory, absolute" },
  { file: "src/git/GitService.ts", where: "applyPatch", arg: "tmpPath", reason: "a file the extension creates in the Git directory, absolute" },
  { file: "src/git/GitService.ts", where: "_followedPaths", arg: "revisions", reason: "callers pass safeRevs() output or the option constants [\"--topo-order\", \"HEAD\", \"--branches\", …]" },
  { file: "src/git/GitPaths.ts", where: "readGitConfig", arg: "args", reason: "both callers pass literal options: [\"--list\", \"--show-origin\", \"-z\"] and [\"--path\", \"--get\", \"core.excludesFile\"]" },
  { file: "src/git/ShelfManager.ts", where: "_applyPatchEntry", arg: "tmpPath", reason: "a file the extension creates (os.tmpdir / Git directory), absolute" },
  { file: "src/git/ShelfManager.ts", where: "_unshelve", arg: "tmpPath", reason: "a file the extension creates, absolute" },
  { file: "src/git/ShelfManager.ts", where: "getFileVersions", arg: "blob", reason: "matched by /^index ([0-9a-f]+)\\.\\.([0-9a-f]+)/: hexadecimal" },
  { file: "src/git/partialChangelists.ts", where: "readHeadVersion", arg: "`${revision}:${filePath}`", reason: "revision is \"HEAD\" or the commit CommitPanelProvider checked with /^[0-9a-f]{7,}$/" },
  // D22 integration: RB reads the blobs through blobText (by bytes when it can decode them).
  { file: "src/git/partialChangelists.ts", where: "blobText", arg: "id", reason: "its callers pass readHeadVersion's id (checked with /^[0-9a-f]{7,}$/) and readOldBlob's base (both callers check /^[0-9a-f]{7,}$/.test(base))" },
  { file: "src/git/savedStash.ts", where: "saveToStash", arg: "message", reason: "`git stash create` takes all its arguments as the message (no option parsing); the message is the extension's text" },
  { file: "src/git/savedStash.ts", where: "restoreFromStash", arg: "saved.hash", reason: "the commit `stash create` printed (or the one listed by `stash list --format=%H`)" },
  { file: "src/git/savedStash.ts", where: "dropStash", arg: "own.ref", reason: "%gd of `stash list`: stash@{n}" },
  { file: "src/git/savedStash.ts", where: "dropStash", arg: "`${dropped}^{commit}`", reason: "matched by /\\(([0-9a-f]{7,})\\)/ in Git's \"Dropped …\" line: hexadecimal" },
  { file: "src/git/savedStash.ts", where: "dropStash", arg: "full", reason: "the output of `rev-parse --verify` of that hexadecimal id, or the id itself" },
  { file: "src/providers/MergeConflictsPanels.ts", where: "showThreeVersionsDiff", arg: "oid", reason: "matched by [0-9a-f]{40,64} in `ls-tree` / `ls-files -s` output" },
  { file: "src/providers/applyPatch.ts", where: "applyPatchFiles", arg: "tmp", reason: "a file the extension creates in the Git directory, absolute" },
  { file: "src/updateProject.ts", where: "stashMessage", arg: "hash", reason: "the stash commit savedStash created (`stash create` output)" },
];

function isAllowed(finding: ArgFinding): boolean {
  return ALLOWED.some((entry) => entry.file === finding.file && entry.where === finding.where && entry.arg === finding.arg);
}

describe("D22-C I5: Git command lines keep refs and paths apart from options (source scan)", () => {
  const sites = scanGitCommandLines(path.join(__dirname, ".."));
  const findings = sites.flatMap((site) => site.args);

  it("every argument that is not a constant is a safeRev'd revision, an object id, a value after `--`, an option value or allowed with its reason", () => {
    const violations = findings.filter((finding) => isViolation(finding) && !isAllowed(finding))
      .map((finding) => `${finding.file}:${finding.line} [${finding.where}] git ${finding.command} … ${finding.arg} → ${finding.verdict}`);
    expect(violations).toEqual([]);
  });

  it("the allow list has no stale entries", () => {
    const stale = ALLOWED.filter((entry) => !findings.some((finding) => isViolation(finding) &&
      finding.file === entry.file && finding.where === entry.where && finding.arg === entry.arg));
    expect(stale).toEqual([]);
  });

  it("the scan covers the extension (not an empty pass)", () => {
    expect(sites.length).toBeGreaterThan(350);
    expect(findings.filter((finding) => /safeRev/.test(finding.verdict)).length).toBeGreaterThan(60);
    expect(findings.filter((finding) => finding.verdict === "after --").length).toBeGreaterThan(40);
    expect(new Set(sites.map((site) => site.file)).size).toBeGreaterThan(15);
  });
});

const ENV = { ...process.env, GIT_CONFIG_GLOBAL: os.devNull, GIT_CONFIG_NOSYSTEM: "1", GIT_AUTHOR_NAME: "t", GIT_AUTHOR_EMAIL: "t@t", GIT_COMMITTER_NAME: "t", GIT_COMMITTER_EMAIL: "t@t" };
Object.assign(process.env, { GIT_CONFIG_GLOBAL: os.devNull, GIT_CONFIG_NOSYSTEM: "1", GIT_AUTHOR_NAME: "t", GIT_AUTHOR_EMAIL: "t@t", GIT_COMMITTER_NAME: "t", GIT_COMMITTER_EMAIL: "t@t" });
const git = (cwd: string, ...args: string[]) => execFileSync("git", args, { cwd, encoding: "utf8", env: ENV }).trim();

/** A repository with a second commit, a tag `--output=<victim>` at the first and a branch `-dash`. */
function evilRepo(): { dir: string; victim: string; tag: string; first: string; second: string } {
  const base = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "d22-refargs-")));
  const dir = path.join(base, "repo");
  fs.mkdirSync(dir);
  const victim = path.join(base, "victim.txt");
  fs.writeFileSync(victim, "precious\n");
  git(dir, "init", "-q", "-b", "main");
  fs.writeFileSync(path.join(dir, "a.txt"), "a\n");
  git(dir, "add", ".");
  git(dir, "commit", "-qm", "first");
  const first = git(dir, "rev-parse", "HEAD");
  fs.writeFileSync(path.join(dir, "a.txt"), "a\nb\n");
  git(dir, "commit", "-qam", "second");
  const second = git(dir, "rev-parse", "HEAD");
  const tag = `--output=${victim}`;
  // `git tag` refuses names that start with "-"; a fetch or update-ref does not.
  git(dir, "update-ref", `refs/tags/${tag}`, first);
  git(dir, "update-ref", "refs/heads/-dash", first);
  return { dir, victim, tag, first, second };
}

describe("D22-C I5: real git, a tag named --output=<file> and a branch named -dash", () => {
  it("safeRev resolves them by their full names, in Git's order; a name of nothing is a bad revision", async () => {
    const { dir, tag } = evilRepo();
    const service = new GitService(dir);
    expect(await service.safeRev(tag)).toBe(`refs/tags/${tag}`);
    expect(await service.safeRev(`${tag}^{commit}`)).toBe(`refs/tags/${tag}^{commit}`);
    expect(await service.safeRev("-dash~0")).toBe("refs/heads/-dash~0");
    expect(await service.safeRev("main")).toBe("main");
    git(dir, "update-ref", "refs/tags/-dash", "HEAD");
    // ref_rev_parse_rules: refs/tags/<name> comes before refs/heads/<name>.
    expect(await service.safeRev("-dash")).toBe("refs/tags/-dash");
    await expect(service.safeRev("--nothing")).rejects.toThrow("bad revision '--nothing'");
  });

  it("log, diff, show, ls-tree, blame, compare and branch lookups of the tag read it as a ref and write nothing", async () => {
    const { dir, victim, tag, first, second } = evilRepo();
    const service = new GitService(dir);
    fs.writeFileSync(path.join(dir, "a.txt"), "changed\n");
    expect((await service.getLog({ branch: [tag] })).commits.map((commit) => commit.hash)).toEqual([first]);
    expect((await service.compareWithWorkingTree(tag)).map((file) => file.path)).toEqual(["a.txt"]);
    expect((await service.getCommitDetail(tag)).commits[0]?.hash).toBe(first);
    expect(await service.getFileAtRevision(tag, "a.txt")).toBe("a\n");
    expect(await service.listFilesAtRevision(tag)).toEqual(["a.txt"]);
    expect((await service.compareBranches(tag, "main")).map((file) => file.path)).toEqual(["a.txt"]);
    expect((await service.compareCommits(tag, second)).map((file) => file.path)).toEqual(["a.txt"]);
    expect((await service.compareRangeCommits(`${tag}..main`)).commits.map((commit) => commit.hash)).toEqual([second]);
    expect((await service.getBlame("a.txt", { revision: tag })).length).toBeGreaterThan(0);
    expect(await service.pathExistsInRevision(tag, "a.txt")).toBe(true);
    expect((await service.validateRevision(tag)).ok).toBe(true);
    expect(fs.readFileSync(victim, "utf8")).toBe("precious\n");
  });

  it("checkout of the tag (Checkout Revision) checks it out detached; the -dash branch cannot be checked out by name", async () => {
    const { dir, victim, tag, first } = evilRepo();
    const service = new GitService(dir);
    await service.checkoutDetached(tag);
    expect(git(dir, "rev-parse", "HEAD")).toBe(first);
    expect(() => git(dir, "symbolic-ref", "-q", "HEAD")).toThrow(); // detached
    git(dir, "checkout", "-q", "main");
    // A local branch name cannot start with "-" (strbuf_check_branch_ref); checkout has no way to take one.
    await expect(service.checkoutBranch("-dash")).rejects.toThrow("not a valid branch name");
    expect(git(dir, "symbolic-ref", "--short", "HEAD")).toBe("main");
    expect(fs.readFileSync(victim, "utf8")).toBe("precious\n");
  });

  it("delete, rename and reset take the names after `--`", async () => {
    const { dir, victim, tag, first } = evilRepo();
    const service = new GitService(dir);
    await service.renameBranch("-dash", "renamed");
    expect(git(dir, "rev-parse", "refs/heads/renamed")).toBe(first);
    git(dir, "update-ref", "refs/heads/-dash", first);
    await service.deleteBranch("-dash", true);
    expect(git(dir, "for-each-ref", "refs/heads/-dash")).toBe("");
    await service.deleteTag(tag);
    expect(git(dir, "for-each-ref", "refs/tags/")).toBe("");
    git(dir, "update-ref", `refs/tags/${tag}`, first);
    await service.resetToCommit(tag, "soft");
    expect(git(dir, "rev-parse", "HEAD")).toBe(first);
    expect(fs.readFileSync(victim, "utf8")).toBe("precious\n");
  });

  it("a deleted branch named like a directory is an invalid reference, the directory keeps its changes (#3)", async () => {
    const { dir } = evilRepo();
    fs.mkdirSync(path.join(dir, "docs"));
    fs.writeFileSync(path.join(dir, "docs", "a.md"), "orig\n");
    git(dir, "add", ".");
    git(dir, "commit", "-qm", "docs");
    fs.writeFileSync(path.join(dir, "docs", "a.md"), "orig\nwork\n");
    const service = new GitService(dir);
    await expect(service.checkoutBranch("docs")).rejects.toThrow(/invalid reference|did not match|not a commit/);
    expect(fs.readFileSync(path.join(dir, "docs", "a.md"), "utf8")).toBe("orig\nwork\n");
  });
});
