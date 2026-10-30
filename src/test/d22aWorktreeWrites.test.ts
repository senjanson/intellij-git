import { describe, expect, it } from "vitest";
import * as fs from "fs";
import * as os from "os";
import * as path from "path";

// D22-A I2: every change of a repository the extension makes itself — Git's WRITE commands (which
// GitService.git runs under the repository's lock, gitLocking), and every direct change of the file
// system (fs.*, vscode.workspace.fs, WorkspaceEdit, TextDocument.save, workspace.saveAll) — takes part
// in the repository's lock. A source scan of the production code: a direct change may only be made
// by the helpers that check the lock (git/worktreeFs.ts, providers/worktreeEdits.ts), or be listed
// below with why it does not change a repository's working tree, index or state. A new direct change
// fails this test until it goes through the helpers (inside the operation's withRepositoryLock) or is
// listed with its reason. The helpers check at run time that the calling chain holds the lock.

const SRC = path.resolve(__dirname, "..");

/** The helpers: the only places that may change a repository's files directly. */
const HELPERS = new Set(["git/worktreeFs.ts", "providers/worktreeEdits.ts"]);

const FS_MUTATORS = [
  "writeFile", "writeFileSync", "appendFile", "appendFileSync", "rm", "rmSync", "rmdir", "rmdirSync", "unlink", "unlinkSync",
  "rename", "renameSync", "mkdir", "mkdirSync", "mkdtemp", "mkdtempSync", "copyFile", "copyFileSync", "cp", "cpSync",
  "symlink", "symlinkSync", "link", "linkSync", "truncate", "truncateSync", "chmod", "chmodSync", "fchmod", "fchmodSync",
  "utimes", "utimesSync", "futimes", "futimesSync", "ftruncate", "ftruncateSync", "createWriteStream", "open", "openSync",
];

/** What changes the file system, and how it is spelled. */
const PATTERNS: Array<{ name: string; regex: RegExp }> = [
  { name: "fs", regex: new RegExp(`\\bfs\\.(?:promises\\.)?(?:${FS_MUTATORS.join("|")})\\s*\\(`) },
  { name: "file handle", regex: /\b(?!fs\b|worktreeFs\b|promises\b)\w+\.(?:writeFile|appendFile|truncate|chmod)\s*\(/ },
  { name: "workspace.fs", regex: /workspace\.fs\.(?:writeFile|delete|rename|copy|createDirectory)\s*\(/ },
  { name: "WorkspaceEdit", regex: /\.applyEdit\s*\(/ },
  { name: "save", regex: /\.save\s*\(\s*\)|\bsaveAll\b/ },
  { name: "process", regex: /(?<![.\w$])(?:execFile|execFileSync|execFileAsync|spawn|spawnSync|exec|execSync)\s*\(/ },
];

/**
 * Direct changes that do not change a repository (or a process that is not a Git WRITE command),
 * each with its reason. `match` is tested against the line of the call (comments removed).
 */
const ALLOWED: Array<{ file: string; match: RegExp; reason: string }> = [
  // The extension's own stores (not a working tree file, the index, refs or the stash).
  { file: "git/ChangelistManager.ts", match: /storeDir|tempPath|this\._rangesPath|\.corrupt-/,
    reason: "Changelists and line changelists in .git/intellij-git (ChangeListManager's workspace.xml): extension data, written when the user changes changelists or when the Commit view derives them — I1 (freeze.ts) decides when the derived updates may happen" },
  { file: "git/ChangelistManager.ts", match: /oldPath|oldDir/,
    reason: "One-time move of the extension's legacy .intellij-git/changelists.json (its own file, never the user's) into .git/intellij-git, in the constructor (synchronous, before any operation of the session)" },
  { file: "git/ShelfManager.ts", match: /tmpPath|this\._shelfDir\b|entryPath/,
    reason: "The Shelf's own store in .git/intellij-git/shelf (ShelveChangesManager's shelf directory): entries and the temporary patch files `git apply` reads; the working tree is changed by shelve/unshelve under the lock (_runExclusive, worktreeFs)" },
  { file: "git/ShelfManager.ts", match: /oldShelfDir|oldParentDir/,
    reason: "One-time move of the extension's legacy .intellij-git/shelf directory (its own data) into .git/intellij-git, in the constructor" },
  { file: "git/ShelfManager.ts", match: /fchmodSync\(fd/,
    reason: "Mode of the file just created through worktreeFs.openSync (whose lock check ran), by its descriptor" },
  { file: "git/ShelfManager.ts", match: /os\.tmpdir|symlinkSync\(bytes|writeFileSync\(file, bytes|chmodSync\(file|rmSync\(dir/,
    reason: "A shelved unversioned file written to a new directory in the system's temporary folder for `git diff --no-index` (Create Patch): outside every repository" },
  { file: "providers/applyPatch.ts", match: /\btmp\b/,
    reason: "The patch of the included files written to the system's temporary folder for `git apply` (PatchApplier): outside every repository; the files are changed by git apply, under the lock" },
  { file: "providers/compareDrafts.ts", match: /file|candidate/,
    reason: "Drafts of HEAD | Staged | Local windows in the extension's globalStorage (D21 #2): outside every repository" },
  { file: "providers/GitLogPanelProvider.ts", match: /filtersPath|mkdirSync\(dir/,
    reason: "The Log's saved filters in the extension's storage (VcsLogProjectTabsProperties): outside every repository" },
  { file: "providers/CommitPanelProvider.ts", match: /uri\.fsPath|encodePatchFile|mkdirSync\(path\.dirname\(file\)/,
    reason: "Create Patch / Copy as Patch to the file the user chose (CreatePatchCommitExecutor, PatchWriter: IntelliJ writes it without the VCS lock): a new output file, not a change of what an operation saves and restores (untracked files are not in `stash create` nor removed by `reset --hard`)" },
  { file: "providers/GitLogPanelProvider.ts", match: /uri\.fsPath|encodePatchFile|mkdirSync\(path\.dirname\(file\)/,
    reason: "Create Patch from the Log to the file the user chose (CreatePatchFromChangesAction → PatchWriter, no VCS lock): a new output file" },
  { file: "providers/CloneDialogPanel.ts", match: /mkdirSync\(parent/,
    reason: "The parent directory of a repository about to be cloned (GitCheckoutProvider.clone): no repository there yet" },
  // Processes: Git (or GPG) commands that do not take the lock, and the runner that does.
  { file: "git/GitService.ts", match: /execFileAsync\(gitExecutable\(\), args/,
    reason: "_runGit / _runGitBuffer: called by GitService.git / gitBuffer, which take the repository's lock for every WRITE command (gitLocking, GitImplBase.lock)" },
  { file: "git/GitService.ts", match: /\["cat-file", "blob"/,
    reason: "Reads a blob (READ): changes nothing" },
  { file: "git/GitService.ts", match: /--list-secret-keys/,
    reason: "GPG's list of secret keys (GitGpgConfigUtils.readSecretKeys): changes nothing" },
  { file: "git/GitService.ts", match: /const child = execFile\(/,
    reason: "_gitWithInput: only `git blame --contents -` (getBlame, READ) is run through it" },
  { file: "git/GitService.ts", match: /lock\.writeFile\(updated\)/,
    reason: "_withIndexLock writes the new index into index.lock, the handle worktreeFs.open created (its lock check ran), inside the operation's withRepositoryLock" },
  { file: "git/GitPaths.ts", match: /rev-parse/, reason: "`git rev-parse --show-toplevel` (READ): changes nothing" },
  { file: "git/GitPaths.ts", match: /check-ignore/, reason: "`git check-ignore -q` (READ): whether the repository above ignores a nested repository; changes nothing" },
  { file: "git/GitPaths.ts", match: /\["config", \.\.\.args\]/, reason: "`git config --list --show-origin` / `--get core.excludesFile` (READ, readGitConfig): the files that decide what a repository ignores; changes nothing" },
  { file: "gitExecutable.ts", match: /VERSION_ARGS/, reason: "`git --version`: changes nothing" },
];

/** The code without comments (string contents kept: "//" in a URL is not a comment). */
function withoutComments(source: string): string {
  let out = "";
  let i = 0;
  while (i < source.length) {
    const c = source[i];
    const next = source[i + 1];
    if (c === "/" && next === "*") {
      const end = source.indexOf("*/", i + 2);
      const comment = source.slice(i, end < 0 ? source.length : end + 2);
      out += comment.replace(/[^\n]/g, " ");
      i += comment.length;
      continue;
    }
    if (c === "/" && next === "/") {
      const end = source.indexOf("\n", i);
      i = end < 0 ? source.length : end;
      continue;
    }
    if (c === "\"" || c === "'" || c === "`") {
      let j = i + 1;
      while (j < source.length && source[j] !== c) j += source[j] === "\\" ? 2 : 1;
      out += source.slice(i, j + 1);
      i = j + 1;
      continue;
    }
    out += c;
    i++;
  }
  return out;
}

function productionFiles(): string[] {
  const files: string[] = [];
  const walk = (dir: string) => {
    for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
      const absolute = path.join(dir, entry.name);
      if (entry.isDirectory()) {
        if (absolute !== path.join(SRC, "test")) walk(absolute);
      } else if (/\.tsx?$/.test(entry.name) && !entry.name.endsWith(".d.ts")) {
        files.push(path.relative(SRC, absolute).split(path.sep).join("/"));
      }
    }
  };
  walk(SRC);
  return files.sort();
}

interface Finding { file: string; line: number; text: string; pattern: string }

function scan(): { findings: Finding[]; imports: Finding[] } {
  const findings: Finding[] = [];
  const imports: Finding[] = [];
  for (const file of productionFiles()) {
    const code = withoutComments(fs.readFileSync(path.join(SRC, file), "utf8"));
    const lines = code.split("\n");
    lines.forEach((text, index) => {
      // fs must be imported as `fs` and its functions not imported by name: the scan sees every call.
      const star = /import\s+\*\s+as\s+(\w+)\s+from\s+["'](?:node:)?fs(?:\/promises)?["']/.exec(text);
      if (star && star[1] !== "fs") imports.push({ file, line: index + 1, text: text.trim(), pattern: "fs alias" });
      const named = /import\s*\{([^}]*)\}\s*from\s*["'](?:node:)?fs(?:\/promises)?["']/.exec(text);
      if (named && named[1].split(",").map((name) => name.trim().split(/\s+as\s+/)[0]).some((name) => FS_MUTATORS.includes(name) || name === "promises")) {
        imports.push({ file, line: index + 1, text: text.trim(), pattern: "fs named import" });
      }
      if (HELPERS.has(file)) return;
      for (const { name, regex } of PATTERNS) {
        if (regex.test(text)) findings.push({ file, line: index + 1, text: text.trim(), pattern: name });
      }
    });
  }
  return { findings, imports };
}

describe("D22-A I2: direct changes of a repository go through the lock-checking helpers", () => {
  it("the scan finds the calls it is meant to find (a self-check of the patterns)", () => {
    const samples = [
      "fs.writeFileSync(file, data);", "await fs.promises.rm(target, { force: true });", "fs.renameSync(a, b);",
      "await lock.writeFile(updated);", "await vscode.workspace.fs.writeFile(uri, bytes);", "await vscode.workspace.applyEdit(edit);",
      "await document.save();", "await vscode.workspace.saveAll(false);", "execFileSync(\"git\", [\"apply\"]);",
    ];
    for (const sample of samples) expect(PATTERNS.some(({ regex }) => regex.test(sample)), sample).toBe(true);
    for (const sample of ["fs.readFileSync(file)", "fs.existsSync(file)", "worktreeFs.writeFileSync(root, file, data)", "fs.lstatSync(file)", "clipboard.writeText(text)"]) {
      expect(PATTERNS.some(({ regex }) => regex.test(sample)), sample).toBe(false);
    }
    expect(withoutComments("a // fs.rmSync(x)\nb /* fs.rmSync(y) */ c \"//x\"")).not.toMatch(/rmSync/);
  });

  it("every direct change is made by a helper, or listed with its reason", () => {
    const { findings, imports } = scan();
    expect(imports, "fs imported under another name or by function").toEqual([]);
    const unlisted = findings.filter((finding) => !ALLOWED.some((entry) => entry.file === finding.file && entry.match.test(finding.text)));
    expect(unlisted.map((finding) => `${finding.file}:${finding.line} [${finding.pattern}] ${finding.text}`)).toEqual([]);
  });

  it("every listed exception still exists and has a reason (no stale entries)", () => {
    const { findings } = scan();
    for (const entry of ALLOWED) {
      expect(entry.reason.length, `${entry.file} ${entry.match}`).toBeGreaterThan(10);
      expect(findings.some((finding) => finding.file === entry.file && entry.match.test(finding.text)), `${entry.file} ${entry.match}`).toBe(true);
    }
  });
});

describe("D22-A I2: the helpers check the lock when they run", () => {
  it("a change outside the repository's lock is refused (WorktreeLockError); inside it, it is made", async () => {
    const { withRepositoryLock } = await import("../git/repositoryLock");
    const { worktreeFs, WorktreeLockError } = await import("../git/worktreeFs");
    const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "d22a-wtfs-")));
    try {
      const file = path.join(root, "f.txt");
      expect(() => worktreeFs.writeFileSync(root, file, "x")).toThrow(WorktreeLockError);
      await expect(worktreeFs.rm(root, file, { force: true })).rejects.toThrow(WorktreeLockError);
      expect(fs.existsSync(file)).toBe(false);
      await withRepositoryLock(root, "test", async () => {
        worktreeFs.writeFileSync(root, file, "x");
        await worktreeFs.rename(root, file, `${file}.2`);
      });
      expect(fs.readFileSync(`${file}.2`, "utf8")).toBe("x");
      // Another repository's lock does not count.
      const other = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "d22a-wtfs-other-")));
      await withRepositoryLock(other, "test", async () => {
        expect(() => worktreeFs.unlinkSync(root, `${file}.2`)).toThrow(WorktreeLockError);
      });
      fs.rmSync(other, { recursive: true, force: true });
    } finally {
      fs.rmSync(root, { recursive: true, force: true });
    }
  });
});
