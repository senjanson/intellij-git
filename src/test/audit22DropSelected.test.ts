import { describe, expect, it } from "vitest";
import { execFileSync } from "child_process";
import * as fs from "fs";
import * as os from "os";
import * as path from "path";
import { GitService } from "../git/GitService";

// Audit 22: Drop Selected Changes of an older commit folds the user's own fixup!/squash! commits too.

const ENV = { GIT_CONFIG_GLOBAL: os.devNull, GIT_CONFIG_NOSYSTEM: "1", GIT_AUTHOR_NAME: "t", GIT_AUTHOR_EMAIL: "t@t", GIT_COMMITTER_NAME: "t", GIT_COMMITTER_EMAIL: "t@t" };
Object.assign(process.env, ENV);
const git = (cwd: string, ...args: string[]) => execFileSync("git", args, { cwd, encoding: "utf8", env: { ...process.env, ...ENV } }).trim();

describe("audit22: drop-selected-changes", () => {
  it("only the dropped change is folded into the commit (IntelliJ GitSquashOperation of [fixup, commit])", async () => {
    const dir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "audit22-drop-")));
    git(dir, "init", "-q", "-b", "main");
    fs.writeFileSync(path.join(dir, "base.txt"), "base\n");
    git(dir, "add", ".");
    git(dir, "commit", "-qm", "base");
    fs.writeFileSync(path.join(dir, "a.txt"), "a\n");
    fs.writeFileSync(path.join(dir, "b.txt"), "b\n");
    git(dir, "add", ".");
    git(dir, "commit", "-qm", "feature");
    const target = git(dir, "rev-parse", "HEAD");
    // The user's own fixup, kept on purpose as a separate commit for review.
    fs.writeFileSync(path.join(dir, "a.txt"), "a reviewed\n");
    git(dir, "commit", "-qam", "fixup! feature");
    fs.writeFileSync(path.join(dir, "c.txt"), "c\n");
    git(dir, "add", ".");
    git(dir, "commit", "-qm", "later");
    const before = git(dir, "log", "--format=%s", "--reverse");
    await new GitService(dir).dropSelectedChanges(target, ["b.txt"]);
    const after = git(dir, "log", "--format=%s", "--reverse");
    console.log("before:", JSON.stringify(before.split("\n")));
    console.log("after: ", JSON.stringify(after.split("\n")));
    expect(after.split("\n")).toEqual(["base", "feature", "fixup! feature", "later"]);
  });
});
