import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { execFileSync } from "child_process";
import * as fs from "fs";
import * as os from "os";
import * as path from "path";
import { GitService } from "../git/GitService";
import { clearVcsConsole, isConsoleCommand, onVcsConsoleChanged, printableCommandLine, recordVcsConsole, vcsConsoleEntries } from "../git/VcsConsole";
import { fetchTagsArgs, gitExecutable, gitSettings } from "../git/GitSettings";
import { badFileNameProblem, detachedRootProblem, hasCrlfProblem, largeFileProblem, runGitCommitChecks } from "../git/commitChecks";
import type { FileChange } from "../types";

const webviewSource = fs.readFileSync(path.join(__dirname, "../webview/commit-panel/index.tsx"), "utf-8");
const logWebviewSource = fs.readFileSync(path.join(__dirname, "../webview/git-log/index.tsx"), "utf-8");
const commitProviderSource = fs.readFileSync(path.join(__dirname, "../providers/CommitPanelProvider.ts"), "utf-8");
const logProviderSource = fs.readFileSync(path.join(__dirname, "../providers/GitLogPanelProvider.ts"), "utf-8");

function runGit(cwd: string, args: string[]): string {
  return execFileSync("git", args, { cwd, encoding: "utf-8" }).trim();
}

let globalConfigDir: string;
const savedGlobal = process.env.GIT_CONFIG_GLOBAL;
beforeAll(() => {
  // Never read or write the user's ~/.gitconfig (core.autocrlf, "Fix and Commit").
  globalConfigDir = fs.mkdtempSync(path.join(os.tmpdir(), "ijg-b4-global-"));
  process.env.GIT_CONFIG_GLOBAL = path.join(globalConfigDir, "gitconfig");
  fs.writeFileSync(process.env.GIT_CONFIG_GLOBAL, "");
});
afterAll(() => {
  if (savedGlobal === undefined) delete process.env.GIT_CONFIG_GLOBAL;
  else process.env.GIT_CONFIG_GLOBAL = savedGlobal;
  fs.rmSync(globalConfigDir, { recursive: true, force: true });
});

describe("VCS Console (multirepo P2-10, P2-11)", () => {
  beforeEach(() => clearVcsConsole());

  it("logs only commands that are not silent in IntelliJ (WRITE lock policy or setSilent(false))", () => {
    for (const args of [
      ["commit", "-m", "x"], ["checkout", "main"], ["reset", "--hard"], ["stash", "push"], ["merge", "a"],
      ["push", "origin", "main"], ["fetch", "--prune", "--all"], ["branch", "-D", "x"], ["branch", "new", "HEAD"],
      ["tag", "v1"], ["tag", "-d", "v1"], ["config", "--global", "core.autocrlf", "input"], ["worktree", "add", "p"],
      ["-C", "/x", "merge", "--ff-only", "u"], ["update-index", "--cacheinfo", "x"], ["apply", "--cached", "p"],
    ]) expect(isConsoleCommand(args), args.join(" ")).toBe(true);
    for (const args of [
      ["status", "--porcelain"], ["log", "-1"], ["diff"], ["rev-parse", "HEAD"], ["for-each-ref"], ["show", "x"],
      ["stash", "list"], ["stash", "show", "--name-status"], ["branch", "--format=%(refname)"], ["branch", "-a"],
      ["tag", "-l"], ["config", "--get", "user.name"], ["config", "core.autocrlf"], ["worktree", "list"],
      ["submodule", "status"], ["cat-file", "blob", "x"], ["blame", "f"], ["ls-files"], ["update-index", "--refresh"],
    ]) expect(isConsoleCommand(args), args.join(" ")).toBe(false);
  });

  it("records '[root] git …' with stdout and stderr lines in one project console, newest last", () => {
    const changes: number[] = [];
    const subscription = onVcsConsoleChanged(() => changes.push(vcsConsoleEntries().length));
    recordVcsConsole("/repo/a", ["commit", "-m", "two words"], "[main 1234] two words\n", "", false);
    recordVcsConsole("/repo/b", ["checkout", "x"], "", "Switched to branch 'x'\n", false);
    recordVcsConsole("/repo/b", ["status"], "clean", "", false);
    subscription.dispose();
    const entries = vcsConsoleEntries();
    expect(entries.map((entry) => [entry.root, entry.command])).toEqual([
      ["/repo/a", 'git commit -m "two words"'],
      ["/repo/b", "git checkout x"],
    ]);
    expect(entries[0].lines).toEqual([{ text: "[main 1234] two words", error: false }]);
    expect(entries[1].lines).toEqual([{ text: "Switched to branch 'x'", error: true }]);
    expect(changes).toEqual([1, 2]);
    expect(printableCommandLine(["commit", "-m", ""])).toBe('git commit -m ""');
  });

  it("keeps the last 1000 lines (VcsConsoleTabService.MAX_PENDING_LINES) and Clear All empties it", () => {
    for (let i = 0; i < 600; i++) recordVcsConsole("/r", ["add", `f${i}`], "out\n", "", false);
    const entries = vcsConsoleEntries();
    expect(entries.reduce((sum, entry) => sum + 1 + entry.lines.length, 0)).toBeLessThanOrEqual(1000);
    expect(entries[entries.length - 1].command).toBe("git add f599");
    clearVcsConsole();
    expect(vcsConsoleEntries()).toEqual([]);
  });

  it("GitService feeds the console with the working directory of each root", async () => {
    const dir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "ijg-b4-console-")));
    try {
      runGit(dir, ["init", "-b", "main"]);
      runGit(dir, ["config", "user.name", "T"]);
      runGit(dir, ["config", "user.email", "t@example.com"]);
      fs.writeFileSync(path.join(dir, "a.txt"), "a\n");
      const service = new GitService(dir);
      await service.git(["add", "a.txt"]);
      await service.git(["status", "--porcelain"]);
      await service.git(["commit", "-m", "first"]);
      await expect(service.git(["checkout", "missing-branch"])).rejects.toBeDefined();
      const entries = vcsConsoleEntries();
      expect(entries.map((entry) => entry.command)).toEqual([
        "git add a.txt", "git commit -m first", "git checkout missing-branch",
      ]);
      expect(entries.every((entry) => entry.root === dir)).toBe(true);
      expect(entries[2].isError).toBe(true);
      expect(entries[2].lines.some((line) => line.error && /missing-branch/.test(line.text))).toBe(true);
      // The per-service trace still has every command (used by the safety tests).
      expect(service.getConsoleLog().some((entry) => entry.command === "git status --porcelain")).toBe(true);
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  it("the Log webview shows Console as a tab next to Log with IntelliJ's console actions", () => {
    expect(logWebviewSource).toContain('`${formatConsoleTime(entry.timestamp)}: [${entry.root}] ${entry.command}`');
    expect(logProviderSource).toContain("onVcsConsoleChanged(");
    expect(logProviderSource).toMatch(/case "clear-console-log":\s*clearVcsConsole\(\)/);
  });
});

describe("Git settings: path to Git and fetch tags (multirepo P2-1)", () => {
  afterEach(() => {
    gitSettings.pathToGit = "";
    gitSettings.fetchTagsMode = "auto";
  });

  it("GitFetchTagsMode.param", () => {
    expect(fetchTagsArgs("auto")).toEqual([]);
    expect(fetchTagsArgs("sync")).toEqual(["--prune-tags"]);
    expect(fetchTagsArgs("always")).toEqual(["--tags"]);
    expect(fetchTagsArgs("never")).toEqual(["--no-tags"]);
  });

  it("fetch passes the tags mode, and every command uses the configured executable", async () => {
    const service = new GitService("/nowhere");
    const calls: string[][] = [];
    vi.spyOn(service, "git").mockImplementation(async (args: string[]) => { calls.push(args); return ""; });
    gitSettings.fetchTagsMode = "never";
    await service.fetch("origin");
    // D22-C I5: the repository after `--`.
    expect(calls[0]).toEqual(["fetch", "--prune", "--no-tags", "--", "origin"]);
    expect(gitExecutable()).toBe("git");
    gitSettings.pathToGit = "  /opt/git/bin/git ";
    expect(gitExecutable()).toBe("/opt/git/bin/git");
  });

  it("a wrong path to Git fails the commands instead of silently using another Git", async () => {
    gitSettings.pathToGit = "/definitely/not/git";
    await expect(new GitService(os.tmpdir()).git(["--version"])).rejects.toMatchObject({ code: "ENOENT" });
  });
});

describe("Git commit checks (GitCheckinHandlerFactory)", () => {
  let dir: string;
  let service: GitService;
  const change = (file: string, status: FileChange["status"] = "added", oldPath?: string): FileChange =>
    ({ path: file, status, staged: true, oldPath });

  beforeEach(() => {
    dir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "ijg-b4-checks-")));
    runGit(dir, ["init", "-b", "main"]);
    runGit(dir, ["config", "user.name", "T"]);
    runGit(dir, ["config", "user.email", "t@example.com"]);
    fs.writeFileSync(path.join(dir, "base.txt"), "base\n");
    runGit(dir, ["add", "."]);
    runGit(dir, ["commit", "-m", "base"]);
    service = new GitService(dir);
  });
  afterEach(() => fs.rmSync(dir, { recursive: true, force: true }));

  it("detached HEAD and rebase in progress, but not an interactive rebase", async () => {
    expect(await detachedRootProblem([{ service, changes: [] }])).toBeUndefined();
    runGit(dir, ["checkout", "--detach"]);
    expect(await detachedRootProblem([{ service, changes: [] }])).toEqual({
      text: `The repository is in the detached HEAD state: ${dir}`,
      detailsLink: "More about detached HEAD",
      detailsUrl: "https://git-scm.com/docs/git-checkout#_detached_head",
    });
    fs.mkdirSync(path.join(dir, ".git", "rebase-merge"));
    expect((await detachedRootProblem([{ service, changes: [] }]))?.text)
      .toBe(`Rebase in progress in the repository: ${dir}. Committing during rebase may lead to the commit loss.`);
    fs.writeFileSync(path.join(dir, ".git", "rebase-merge", "interactive"), "");
    expect(await detachedRootProblem([{ service, changes: [] }])).toBeUndefined();
  });

  it("large files over the limit, unless the repository uses Git LFS", async () => {
    fs.writeFileSync(path.join(dir, "big.bin"), Buffer.alloc(2 * 1024 * 1024 + 10));
    const roots = [{ service, changes: [change("big.bin"), change("base.txt", "modified")] }];
    expect(await largeFileProblem(roots, 50)).toBeUndefined();
    expect((await largeFileProblem(roots, 1))?.text).toBe(
      "You are about to commit a large file into the repository: 1 file with the total size of 2MB.\n" +
      "It is not recommended to store large files in a Git repository. Consider using Git LFS.");
    runGit(dir, ["config", "lfs.repositoryformatversion", "0"]);
    expect(await largeFileProblem(roots, 1)).toBeUndefined();
  });

  it("names not allowed on Windows, only for new or moved paths", () => {
    const check = (changes: FileChange[]) => badFileNameProblem([{ service, changes }])?.text;
    expect(check([change("src/aux.txt")])).toBe(
      "Some files use reserved names that are not allowed on Windows: 'aux.txt'.\nIf you commit, it will not be possible to check out the Git repository on Windows.");
    expect(check([change("a:b.txt")])).toMatch(/^Some of the file names contain characters that are not allowed on Windows: 'a:b.txt'/);
    expect(check([change("con/x.txt")])).toMatch(/'con'/);
    expect(check([change("src/aux.txt", "modified")])).toBeUndefined();
    expect(check([change("console.txt"), change("aux.txt", "deleted")])).toBeUndefined();
    expect(check([change("nul.c", "renamed", "old.c")])).toMatch(/'nul.c'/);
  });

  it("CRLF files without text/crlf attributes while core.autocrlf is not true/input", async () => {
    fs.writeFileSync(path.join(dir, "win.txt"), "a\r\nb\r\n");
    fs.writeFileSync(path.join(dir, "unix.txt"), "a\nb\n");
    const roots = [{ service, changes: [change("win.txt"), change("unix.txt")] }];
    expect(await hasCrlfProblem([{ service, changes: [change("unix.txt")] }])).toBe(false);
    expect(await hasCrlfProblem(roots)).toBe(true);
    fs.writeFileSync(path.join(dir, ".gitattributes"), "*.txt text\n");
    expect(await hasCrlfProblem(roots)).toBe(false);
    fs.rmSync(path.join(dir, ".gitattributes"));
    runGit(dir, ["config", "core.autocrlf", "input"]);
    expect(await hasCrlfProblem(roots)).toBe(false);
  });

  it("runs the enabled checks; Cancel in the CRLF dialog is a problem, Fix and Commit sets core.autocrlf globally", async () => {
    fs.writeFileSync(path.join(dir, "win.txt"), "a\r\n");
    runGit(dir, ["checkout", "--detach"]);
    const roots = [{ service, changes: [change("win.txt"), change("prn.txt")] }];
    fs.writeFileSync(path.join(dir, "prn.txt"), "x\n");
    const all = { warnAboutCrlf: true, warnAboutLargeFiles: true, warnAboutLargeFilesLimitMb: 50, warnAboutDetachedHead: true, warnAboutBadFileNames: true };
    const cancelled = await runGitCommitChecks(roots, all, async () => "cancel", false);
    expect(cancelled.map((problem) => problem.text)).toEqual([
      "You are about to commit CRLF line separators to the Git repository",
      `The repository is in the detached HEAD state: ${dir}`,
      expect.stringMatching(/reserved names .* 'prn.txt'/),
    ]);
    const none = await runGitCommitChecks(roots, {
      ...all, warnAboutCrlf: false, warnAboutDetachedHead: false, warnAboutBadFileNames: false,
    }, async () => { throw new Error("not asked"); }, false);
    expect(none).toEqual([]);
    // Bad file names are not checked on Windows (SystemInfo.isWindows).
    expect((await runGitCommitChecks(roots, { ...all, warnAboutCrlf: false, warnAboutDetachedHead: false }, async () => "cancel", true))).toEqual([]);
    const fixed = await runGitCommitChecks(roots, { ...all, warnAboutDetachedHead: false, warnAboutBadFileNames: false }, async () => "fix", false);
    expect(fixed).toEqual([]);
    expect(fs.readFileSync(process.env.GIT_CONFIG_GLOBAL!, "utf-8")).toMatch(/autocrlf = (input|true)/);
  });

  it("the Commit view shows the problems and turns the button into \"Commit Anyway\"", () => {
    expect(commitProviderSource).toMatch(/_commitChecksPass\(\[await this\._commitCheckRoot\(this\._gitService, msg\.commitAll, msg\.changes\)\], msg\.skipCommitChecks\)/);
    expect(commitProviderSource.match(/_commitChecksPass\(/g)?.length).toBeGreaterThanOrEqual(6);
    expect(webviewSource).toContain('case "commit-checks-failed":');
    expect(webviewSource).toContain("return state.skipCommitChecks ? `${name} Anyway` : name;");
    expect(webviewSource).toMatch(/stagedSignature\(state\.staged\) !== stagedSignature\(msg\.staged\)\) \{[\s\S]*?resetCommitChecksResult\(\)/);
  });
});

describe("Git view shortcuts (multirepo P2-4, P2-9, inventory B.16)", () => {
  it("⌘K in the Git Log asks for the Commit view; in the Commit view it focuses the message", () => {
    expect(logWebviewSource).toMatch(/vscode\.postMessage\(\{ type: "checkin-project" \}\)/);
    expect(logProviderSource).toMatch(/case "checkin-project":\s*await vscode\.commands\.executeCommand\("intellijGit\.commit"\)/);
    expect(webviewSource).toMatch(/matchesShortcut\(event, "checkin"\)\) \{[\s\S]*?getElementById\("commit-message"\)[\s\S]*?focus\(\)/);
    expect(webviewSource).toContain('case "focus-commit-message": {');
  });

  it("Log table: F2 / ⇧F6 Edit Commit Message, ⌥⌘N New Branch, ⌥⇧⌘C Copy Revision Number, ⌃⌘A Show All Affected Files", () => {
    expect(logWebviewSource).toMatch(/e\.key === "F2" \|\| \(e\.shiftKey && e\.key === "F6"\)[\s\S]*?type: "reword-commit"/);
    expect(logWebviewSource).toMatch(/e\.code === "KeyN" && !state\.fileHistoryMode\)[\s\S]*?type: "new-branch-from-commit"/);
    expect(logWebviewSource).toMatch(/e\.code === "KeyC"\) \{[\s\S]*?copySelectedRevisionNumbers\(\)/);
    expect(logWebviewSource).toMatch(/e\.metaKey && e\.ctrlKey && !e\.altKey && !e\.shiftKey : e\.altKey && e\.shiftKey[\s\S]*?state\.fileHistoryAllFiles = true/);
  });

  it("Commit view: ⌃O Show Commit Options and Ctrl+M Commit Message History on Windows/Linux", () => {
    expect(webviewSource).toContain('history: "Ctrl+M"');
    expect(webviewSource).toMatch(/case "options":\s*return event\.ctrlKey && !event\.metaKey/);
    expect(webviewSource).toMatch(/matchesShortcut\(event, "options"\)\) \{[\s\S]*?btn-commit-options/);
  });
});
