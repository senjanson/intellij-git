import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { execFileSync, spawnSync } from "child_process";
import * as fs from "fs";
import * as os from "os";
import * as path from "path";

// D21 #4: a hunk's body is exactly as many lines as its "@@ -a,b +c,d @@" header counts (b old
// lines, d new lines, "\ No newline at end of file" not counted) — git apply's parse_fragment.
// Body lines that look like header lines ("--- x" is the removed line "-- x", "+++ y" the added
// "++ y", "@@ …" a line of the file) must never be taken for file headers: the reverse patch of
// the Shelf, the files of a non-Git unified diff (Apply Patch / Import Patches), the shelved
// "after" text (Show Diff) and the Apply Patch preview. Every check is against real Git.

vi.mock("vscode", () => ({
  window: { showInformationMessage: vi.fn(), showErrorMessage: vi.fn(), showWarningMessage: vi.fn(), withProgress: async (_o: unknown, task: () => unknown) => task() },
  workspace: { getConfiguration: () => ({ get: (_key: string, fallback?: unknown) => fallback }), textDocuments: [] },
  commands: { executeCommand: vi.fn() },
  env: { clipboard: { writeText: vi.fn(), readText: vi.fn() } },
  Uri: { file: (fsPath: string) => ({ fsPath, toString: () => fsPath }) },
  ProgressLocation: { Notification: 15, Window: 10 },
  EventEmitter: class { event = () => ({ dispose() {} }); fire() {} dispose() {} },
}));

const env = { ...process.env, GIT_CONFIG_GLOBAL: "/dev/null", GIT_CONFIG_NOSYSTEM: "1", GIT_EDITOR: ":" };
const git = (cwd: string, args: string[], input?: Buffer) => execFileSync("git", args, { cwd, env, input, maxBuffer: 64 * 1024 * 1024 });

let root: string;
beforeEach(() => {
  root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "d21-patch-")));
});
afterEach(() => fs.rmSync(root, { recursive: true, force: true }));

function repo(dir: string, files: Record<string, string>): string {
  fs.mkdirSync(dir, { recursive: true });
  git(dir, ["init", "-q"]);
  git(dir, ["config", "user.name", "T"]);
  git(dir, ["config", "user.email", "t@e.com"]);
  git(dir, ["config", "core.autocrlf", "false"]);
  write(dir, files);
  git(dir, ["add", "-A"]);
  git(dir, ["commit", "-qm", "base"]);
  return dir;
}
function write(dir: string, files: Record<string, string | null>): void {
  for (const [name, content] of Object.entries(files)) {
    const file = path.join(dir, name);
    if (content === null) fs.rmSync(file, { force: true });
    else {
      fs.mkdirSync(path.dirname(file), { recursive: true });
      fs.writeFileSync(file, Buffer.from(content, "latin1"));
    }
  }
}
const read = (dir: string, name: string) => (fs.existsSync(path.join(dir, name)) ? fs.readFileSync(path.join(dir, name)).toString("latin1") : null);

/** A file whose lines look like patch headers; the changes make body lines "--- …", "+++ …", "-@@ …". */
const lines = (...items: string[]) => items.map((item) => `${item}\n`).join("");
const filler = (from: number, count: number) => Array.from({ length: count }, (_, index) => `line ${from + index}`);
const BASE: Record<string, string> = {
  "dash.txt": lines("-- old", ...filler(1, 8), "--- marker", "+++ marker", "@@ -1,2 +1,2 @@ fake", "\\ No newline at end of file", ...filler(20, 8), "++ kept", "tail"),
  "noeol.txt": lines("a", "b") + "-- last",
  "eol-added.txt": lines("x") + "-- y",
  "plain.txt": lines("one", "two", "three"),
  "removed.txt": lines("-- gone", "++ gone too"),
};
const CHANGED: Record<string, string | null> = {
  "dash.txt": lines("++ new", ...filler(1, 8), "+++ marker", "--- marker", "@@ -9 +9 @@ fake changed", "\\ changed", ...filler(20, 8), "-- kept", "tail"),
  "noeol.txt": lines("a", "b") + "++ last",
  "eol-added.txt": lines("x", "-- y"),
  "plain.txt": lines("one", "--- 2", "three"),
  "removed.txt": null,
  "added.txt": lines("+++ fresh", "--- fresh"),
};

/** `diff -ruN a b` of two directories: a unified diff that is not a Git patch (no "diff --git", dates after the names, epoch dates for new and removed files). */
function plainUnifiedDiff(before: Record<string, string>, after: Record<string, string | null>): Buffer {
  const parent = path.join(root, "plain-diff");
  fs.rmSync(parent, { recursive: true, force: true });
  const a = path.join(parent, "a");
  const b = path.join(parent, "b");
  fs.mkdirSync(a, { recursive: true });
  fs.mkdirSync(b, { recursive: true });
  write(a, before);
  write(b, { ...before, ...after });
  const result = spawnSync("diff", ["-ruN", "a", "b"], { cwd: parent });
  expect(result.status).toBe(1);
  return result.stdout;
}

const changedPaths = () => Object.keys(CHANGED).sort();

describe("D21 #4: patch bodies are counted by the hunk header", () => {
  it("Shelf: the reverse patch of shelved changes applies with git apply and takes them back byte for byte", async () => {
    const dir = repo(path.join(root, "shelf"), BASE);
    write(dir, CHANGED);
    git(dir, ["add", "-N", "added.txt"]);
    const { GitService } = await import("../git/GitService");
    const { ShelfManager } = await import("../git/ShelfManager");
    const manager = new ShelfManager(new GitService(dir), dir);
    const tracked = changedPaths().filter((name) => name !== "added.txt");
    const entry = await manager.shelveFiles(tracked, "tricky", true);
    expect(Object.keys(entry.patches).sort()).toEqual(tracked);
    const reverse = await manager.createPatch(entry.id, undefined, true);
    const patchFile = path.join(root, "reverse.patch");
    fs.writeFileSync(patchFile, reverse);
    git(dir, ["apply", "--check", patchFile]);
    git(dir, ["apply", patchFile]);
    for (const name of tracked) expect(read(dir, name), name).toBe(BASE[name] ?? null);
    // And the forward patch brings them to a clean clone.
    const clone = path.join(root, "clone");
    git(root, ["clone", "-q", "-c", "core.autocrlf=false", dir, clone]);
    const forward = path.join(root, "forward.patch");
    fs.writeFileSync(forward, await manager.createPatch(entry.id, undefined, false));
    git(clone, ["apply", forward]);
    for (const name of tracked) expect(read(clone, name), name).toBe(CHANGED[name]);
  });

  it("Shelf Show Diff: a removed body line '-- /dev/null' does not make the file new", async () => {
    const dir = repo(path.join(root, "devnull"), { "f.txt": lines("-- /dev/null", "keep") });
    write(dir, { "f.txt": lines("++ /dev/null", "keep") });
    const { GitService } = await import("../git/GitService");
    const { ShelfManager } = await import("../git/ShelfManager");
    const manager = new ShelfManager(new GitService(dir), dir);
    const entry = await manager.shelveFiles(["f.txt"], "devnull", true);
    // Imported patches (no blob ids) take the local file as the base: put HEAD's text back first.
    git(dir, ["checkout", "--", "f.txt"]);
    const imported = path.join(root, "devnull.patch");
    fs.writeFileSync(imported, plainUnifiedDiff({ "f.txt": lines("-- /dev/null", "keep") }, { "f.txt": lines("++ /dev/null", "keep") }));
    const { imported: [list] } = manager.importPatches([imported]);
    await expect(manager.getFileVersions(list.id, "f.txt")).resolves.toEqual({ before: lines("-- /dev/null", "keep"), after: lines("++ /dev/null", "keep") });
    await expect(manager.getFileVersions(entry.id, "f.txt")).resolves.toEqual({ before: lines("-- /dev/null", "keep"), after: lines("++ /dev/null", "keep") });
  });

  it("a non-Git unified diff: Apply Patch lists exactly its files, previews and applies them; Import Patches keeps them", async () => {
    const dir = repo(path.join(root, "plain"), BASE);
    const patch = plainUnifiedDiff(BASE, CHANGED);
    const { readPatchFiles } = await import("../git/patchFiles");
    expect(readPatchFiles(patch).map((file) => file.path).sort()).toEqual(changedPaths());
    const { describePatchFiles, patchPreview, applyPatchFiles } = await import("../providers/applyPatch");
    const { GitService } = await import("../git/GitService");
    // The dialog: every file, valid (a new file's epoch-dated "---" side is not its base: TextFilePatch.isNewFile).
    const stripped = patch;
    const dialog = describePatchFiles(dir, stripped);
    expect(dialog.map((file) => `${file.path}:${file.status}:${file.valid}`).sort()).toEqual([
      "added.txt:added:true", "dash.txt:modified:true", "eol-added.txt:modified:true", "noeol.txt:modified:true", "plain.txt:modified:true", "removed.txt:deleted:true",
    ]);
    for (const name of changedPaths()) {
      if (CHANGED[name] === null) continue;
      expect(patchPreview(dir, stripped, name)?.after, name).toBe(CHANGED[name]);
    }
    await expect(applyPatchFiles(new GitService(dir), stripped, changedPaths())).resolves.toEqual([]);
    for (const name of changedPaths()) expect(read(dir, name), name).toBe(CHANGED[name]);
    // Import Patches: one shelved change per file.
    const { ShelfManager } = await import("../git/ShelfManager");
    const patchFile = path.join(root, "my_fix.patch");
    fs.writeFileSync(patchFile, stripped);
    const { imported } = new ShelfManager(new GitService(dir), dir).importPatches([patchFile]);
    expect(imported[0].files.map((file) => `${file.path}:${file.status}`).sort()).toEqual(dialog.map((file) => `${file.path}:${file.status}`).sort());
  });

  it("the Apply Patch preview ignores what follows the last hunk (format-patch's '-- ' signature)", async () => {
    const dir = repo(path.join(root, "fp"), { "f.txt": lines("one", "two", ...filler(3, 10)) });
    write(dir, { "f.txt": lines("one", "TWO", ...filler(3, 10)) });
    git(dir, ["commit", "-qam", "change"]);
    const patch = git(dir, ["format-patch", "-1", "--stdout"]);
    expect(patch.toString()).toMatch(/\n-- \n[0-9.]+/);
    git(dir, ["reset", "-q", "--hard", "HEAD~1"]);
    const { patchPreview } = await import("../providers/applyPatch");
    expect(patchPreview(dir, patch, "f.txt")?.after).toBe(lines("one", "TWO", ...filler(3, 10)));
  });
});

/** Random files of lines that look like patch syntax. */
const TRICKY = ["-- a", "++ b", "--- c", "+++ d", "@@ -1 +1 @@", "@@ -1,3 +1,3 @@ x", "\\ No newline at end of file", " x", "", "diff --git a/x b/x", "index 0000000..1111111", "plain", "-", "+", "---", "+++"];
function rng(seed: number) {
  let state = seed >>> 0;
  return () => {
    state = (state * 1664525 + 1013904223) >>> 0;
    return state / 2 ** 32;
  };
}

describe("D21 #4: random contents of header-like lines (invariant against real Git)", () => {
  it("reverse patch, applied text and the files of Git and non-Git diffs agree with Git for 60 random cases", async () => {
    const { reverseUnifiedDiff, applyPatchToText } = await import("../git/ShelfManager");
    const { readPatchFiles, byteString, fromByteString } = await import("../git/patchFiles");
    let checks = 0;
    for (let seed = 1; seed <= 60; seed++) {
      const random = rng(seed);
      const pick = () => TRICKY[Math.floor(random() * TRICKY.length)];
      const content = (count: number) => Array.from({ length: count }, pick);
      const before: Record<string, string> = {};
      const after: Record<string, string | null> = {};
      const fileCount = 1 + Math.floor(random() * 3);
      for (let index = 0; index < fileCount; index++) {
        const name = `f${index}.txt`;
        const base = content(2 + Math.floor(random() * 14));
        // A removed "-- …" line next to an added "++ …" one: the body lines "--- …" / "+++ …".
        const pairs = Math.floor(random() * 3);
        const paired = new Set<number>();
        for (let pair = 0; pair < pairs; pair++) {
          const at = Math.floor(random() * base.length);
          base[at] = `-- p${pair}`;
          paired.add(at);
        }
        const next = base.map((line, at) => (paired.has(at) ? `++ q${at}` : line));
        // Several edits: replace, insert, delete, far apart or next to each other.
        for (let edit = 1 + Math.floor(random() * 4); edit > 0; edit--) {
          const at = Math.floor(random() * (next.length + 1));
          const kind = random();
          if (kind < 0.4 && at < next.length) next[at] = pick();
          else if (kind < 0.7) next.splice(at, 0, pick(), pick());
          else if (next.length > 1) next.splice(Math.min(at, next.length - 1), 1);
        }
        const noEol = (list: string[], flag: boolean) => list.map((line, i) => (i === list.length - 1 && flag ? line : `${line}\n`)).join("");
        before[name] = noEol(base, random() < 0.3);
        after[name] = noEol(next, random() < 0.3);
      }
      const dir = path.join(root, `r${seed}`);
      repo(dir, before);
      write(dir, after);
      const patch = git(dir, ["diff", "--no-ext-diff", "--no-color"]);
      if (patch.length === 0) continue;
      const changed = Object.keys(after).filter((name) => before[name] !== after[name]).sort();
      // Every file of the Git patch, each section applying to its base text.
      const gitFiles = readPatchFiles(patch);
      expect(gitFiles.map((file) => file.path).sort(), `seed ${seed}`).toEqual(changed);
      for (const file of gitFiles) {
        expect(applyPatchToText(before[file.path], byteString(file.section)), `seed ${seed} ${file.path}`).toBe(after[file.path]);
        checks++;
      }
      // The reverse patch takes the changes back.
      const reversePatch = path.join(root, `r${seed}.reverse.patch`);
      fs.writeFileSync(reversePatch, fromByteString(reverseUnifiedDiff(byteString(patch))));
      git(dir, ["apply", reversePatch]);
      for (const name of Object.keys(before)) expect(read(dir, name), `seed ${seed} reverse ${name}`).toBe(before[name]);
      checks++;
      // The same changes as a non-Git unified diff.
      const plain = plainUnifiedDiff(before, after);
      const plainFiles = readPatchFiles(plain);
      expect(plainFiles.map((file) => file.path).sort(), `seed ${seed} plain`).toEqual(changed);
      for (const file of plainFiles) {
        const name = file.path;
        expect(applyPatchToText(before[name], byteString(file.section)), `seed ${seed} plain ${name}`).toBe(after[name]);
        checks++;
      }
    }
    expect(checks).toBeGreaterThan(150);
  }, 120_000);
});
