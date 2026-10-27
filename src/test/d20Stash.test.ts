import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { execFileSync } from "child_process";
import * as fs from "fs";
import * as os from "os";
import * as path from "path";

// D20 #3: the stash an operation saves local changes to is created, restored and dropped by its
// commit, whatever other processes do to the stash list in between, and every way it can end is
// reported as it really ended (Update Project, GitPreservingProcess of Log actions, the Stash tab).
const mocks = vi.hoisted(() => ({ info: [] as string[], errors: [] as string[], warnings: [] as string[] }));
vi.mock("vscode", () => ({
  window: {
    showInformationMessage: async (message: string) => { mocks.info.push(message); return undefined; },
    showErrorMessage: async (message: string) => { mocks.errors.push(message); return undefined; },
    showWarningMessage: async (message: string) => { mocks.warnings.push(message); return undefined; },
    withProgress: async (_options: unknown, task: () => unknown) => task(),
    createStatusBarItem: () => ({ show() {}, hide() {}, dispose() {} }),
  },
  workspace: { getConfiguration: () => ({ get: (_key: string, fallback: unknown) => fallback }) },
  commands: { executeCommand: async () => undefined },
  ProgressLocation: { Notification: 15 },
  StatusBarAlignment: { Left: 1, Right: 2 },
  ThemeIcon: class { constructor(readonly id: string) {} },
}));

import { GitService } from "../git/GitService";
import { popSavedStash, updateProject } from "../updateProject";

beforeAll(() => {
  Object.assign(process.env, {
    GIT_CONFIG_GLOBAL: os.devNull,
    GIT_CONFIG_NOSYSTEM: "1",
    GIT_AUTHOR_NAME: "Test",
    GIT_AUTHOR_EMAIL: "test@example.com",
    GIT_COMMITTER_NAME: "Test",
    GIT_COMMITTER_EMAIL: "test@example.com",
  });
});

function git(cwd: string, ...args: string[]): string {
  return execFileSync("git", args, { cwd, encoding: "utf8", env: { ...process.env, GIT_EDITOR: ":" } }).trim();
}
const read = (dir: string, file: string) => (fs.existsSync(path.join(dir, file)) ? fs.readFileSync(path.join(dir, file), "utf8") : null);
/** The stash list as hash → message. */
function stashes(dir: string): Map<string, string> {
  return new Map(git(dir, "stash", "list", "--format=%H%x1f%gs").split("\n").filter(Boolean).map((line) => line.split("\x1f") as [string, string]));
}

function mulberry32(seed: number): () => number {
  return () => {
    seed |= 0; seed = (seed + 0x6d2b79f5) | 0;
    let t = Math.imul(seed ^ (seed >>> 15), 1 | seed);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

let base: string;
beforeEach(() => {
  base = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "d20-stash-")));
  mocks.info = []; mocks.errors = []; mocks.warnings = [];
});
afterEach(() => {
  vi.restoreAllMocks();
  fs.rmSync(base, { recursive: true, force: true });
});

interface Fixture {
  dir: string;
  service: GitService;
  /** Stash commits of "another process", not in the list yet: stored into it when the test wants. */
  pool: Array<{ hash: string; message: string }>;
}

/**
 * A repository `a` with an unpushed commit, tracking a remote that has another one (remote.txt),
 * with local changes: a.txt
 * modified, s.txt staged as a new file. Two unrelated entries are in the stash list already.
 * `conflicting`: the remote commit changes a.txt's line too.
 */
function fixture(name: string, options: { conflicting?: boolean; pool?: number } = {}): Fixture {
  const root = path.join(base, name);
  fs.mkdirSync(root);
  const remote = path.join(root, "remote.git");
  git(root, "init", "-q", "--bare", "-b", "main", remote);
  const dir = path.join(root, "a");
  fs.mkdirSync(dir);
  git(dir, "init", "-q", "-b", "main");
  git(dir, "config", "commit.gpgsign", "false");
  fs.writeFileSync(path.join(dir, "a.txt"), "a\n");
  fs.writeFileSync(path.join(dir, "b.txt"), "b\n");
  git(dir, "add", "-A"); git(dir, "commit", "-qm", "init");
  git(dir, "remote", "add", "origin", remote);
  git(dir, "push", "-q", "-u", "origin", "main");
  // An unpushed commit: the update rebases (no fast-forward), so the local changes must be saved.
  fs.writeFileSync(path.join(dir, "l.txt"), "local commit\n");
  git(dir, "add", "-A"); git(dir, "commit", "-qm", "local work");
  const other = path.join(root, "other");
  git(root, "clone", "-q", remote, other);
  if (options.conflicting) fs.writeFileSync(path.join(other, "a.txt"), "a\ntheirs\n");
  else fs.writeFileSync(path.join(other, "remote.txt"), "remote\n");
  git(other, "add", "-A"); git(other, "commit", "-qm", "remote change"); git(other, "push", "-q", "origin", "main");
  // Unrelated stash commits (changes to b.txt), made without touching the stash list.
  const pool: Fixture["pool"] = [];
  for (let index = 0; index < (options.pool ?? 8) + 2; index++) {
    fs.writeFileSync(path.join(dir, "b.txt"), `b other-${index}\n`);
    const hash = git(dir, "stash", "create", `other-${index}`);
    pool.push({ hash, message: `On main: other-${index}` });
  }
  git(dir, "checkout", "--", "b.txt");
  for (const entry of pool.splice(0, 2)) git(dir, "stash", "store", "-m", entry.message, entry.hash);
  fs.writeFileSync(path.join(dir, "a.txt"), "a\nmine\n");
  fs.writeFileSync(path.join(dir, "s.txt"), "staged\n");
  git(dir, "add", "s.txt");
  return { dir, service: new GitService(dir), pool };
}

/** Runs `before(args)` before every Git command the service runs (commands of other processes interleave there). */
function interpose(service: GitService, before: (args: string[]) => void): void {
  const original = service.git.bind(service);
  vi.spyOn(service, "git").mockImplementation(async (args: string[], ...rest: any[]) => {
    before(args);
    return original(args, ...rest);
  });
}

const update = (service: GitService) => updateProject({
  roots: [{ service, name: "a" }], method: "rebase", saveChangesPolicy: "stash", sync: false, shelve: vi.fn(),
});

const isStash = (args: string[], sub: string) => args[0] === "stash" && args[1] === sub;

describe("D20 #3 Update Project: the saved stash under concurrent stash list changes", () => {
  it("random interleavings: own changes come back, other entries are kept as they were, and the own entry is removed or reported", async () => {
    // Invariants: the own changes come back and no other entry is applied; every other entry is
    // in the list with its message; the own entry is gone, or — when the list kept changing under
    // every drop attempt — it is still listed and the one warning says so (and nothing else).
    let clean = 0;
    for (let seed = 1; seed <= 30; seed++) {
      const { dir, service, pool } = fixture(`seed-${seed}`);
      const random = mulberry32(seed);
      const expected = stashes(dir);
      let saving = false;
      interpose(service, (args) => {
        if (isStash(args, "create") || isStash(args, "push")) saving = true;
        if (!saving || random() > 0.3) return;
        const listed = [...stashes(dir).keys()].filter((hash) => expected.has(hash));
        if (pool.length > 0 && (listed.length === 0 || random() < 0.65)) {
          // Another process stashes.
          const entry = pool.shift()!;
          git(dir, "stash", "store", "-m", entry.message, entry.hash);
          expected.set(entry.hash, entry.message);
        } else if (listed.length > 0) {
          // Another process drops one of its own entries.
          const hash = listed[Math.floor(random() * listed.length)];
          const ref = git(dir, "stash", "list", "--format=%gd %H").split("\n").find((line) => line.endsWith(hash))!.split(" ")[0];
          git(dir, "stash", "drop", "-q", ref);
          expected.delete(hash);
        }
      });
      const result = await update(service);
      const context = `seed ${seed}`;
      expect(result, context).toBe("success");
      expect(read(dir, "remote.txt"), context).toBe("remote\n");
      expect(read(dir, "a.txt"), context).toBe("a\nmine\n");
      expect(read(dir, "b.txt"), context).toBe("b\n"); // no other entry was applied
      expect(git(dir, "diff", "--cached", "--name-only"), context).toBe("s.txt");
      const list = stashes(dir);
      const own = [...list].filter(([hash]) => !expected.has(hash));
      expect(new Map([...list].filter(([hash]) => expected.has(hash))), context).toEqual(expected);
      expect(mocks.errors, context).toEqual([]);
      if (own.length === 0) {
        expect(mocks.warnings, context).toEqual([]);
        clean++;
      } else {
        expect(own, context).toHaveLength(1);
        expect(own[0][1], context).toMatch(/^On main: Uncommitted changes before Update at /);
        expect(mocks.warnings, context).toEqual([
          `Local changes were restored, but the stash "${own[0][1]}" (${own[0][0].slice(0, 8)}) could not be removed from the stash list: the stash list kept changing`,
        ]);
      }
      mocks.warnings = [];
      vi.restoreAllMocks();
    }
    // Most interleavings end with the own entry removed.
    expect(clean).toBeGreaterThanOrEqual(20);
  }, 180_000);

  it("another stash pushed right after the save is not taken for the saved one", async () => {
    const { dir, service, pool } = fixture("after-save");
    const expected = stashes(dir);
    const entry = pool.shift()!;
    let pushed = false;
    interpose(service, (args) => {
      // S20 read refs/stash after `stash push`; now `stash store` (or that read) is the moment.
      const afterSave = (args[0] === "rev-parse" && args.includes("refs/stash") && git(dir, "stash", "list").includes("Uncommitted changes before Update")) ||
        (args[0] === "reset" && args.includes("--hard"));
      if (!pushed && afterSave) {
        pushed = true;
        git(dir, "stash", "store", "-m", entry.message, entry.hash);
        expected.set(entry.hash, entry.message);
      }
    });
    expect(await update(service)).toBe("success");
    expect(pushed).toBe(true);
    expect(read(dir, "a.txt")).toBe("a\nmine\n");
    expect(read(dir, "b.txt")).toBe("b\n");
    expect(stashes(dir)).toEqual(expected);
    expect(mocks.warnings).toEqual([]);
  });

  it("an entry dropped by mistake that cannot be put back is named, with the command that puts it back", async () => {
    const { dir, service, pool } = fixture("store-fails");
    const before = stashes(dir);
    const entry = pool.shift()!;
    let raced = false;
    interpose(service, (args) => {
      if (!raced && isStash(args, "drop")) {
        // Between looking our entry up and dropping it, another entry takes its place…
        raced = true;
        git(dir, "stash", "store", "-m", entry.message, entry.hash);
      } else if (raced && isStash(args, "store")) {
        // …and putting that one back fails.
        throw Object.assign(new Error("fatal: cannot lock ref 'refs/stash'"), { stderr: "fatal: cannot lock ref 'refs/stash'" });
      }
    });
    expect(await update(service)).toBe("success");
    expect(raced).toBe(true);
    // The changes came back (reported as restored, not as "not restored").
    expect(read(dir, "a.txt")).toBe("a\nmine\n");
    expect(mocks.warnings).toHaveLength(1);
    const warning = mocks.warnings[0];
    expect(warning).toMatch(/^Local changes were restored, but while removing the stash "On main: Uncommitted changes before Update at [^"]+" \([0-9a-f]{8}\) another stash entry was dropped by mistake/);
    expect(warning).toContain(`"${entry.message}" (${entry.hash.slice(0, 8)})`);
    expect(warning).toContain(`git stash store -m '${entry.message}' ${entry.hash}`);
    expect(warning).toContain("is still in the stash list");
    expect(warning).not.toMatch(/not restored/);
    // What the text says is what happened: the other entry is gone, ours is still listed…
    const list = stashes(dir);
    expect(list.has(entry.hash)).toBe(false);
    expect([...list.values()].filter((message) => message.includes("Uncommitted changes before Update"))).toHaveLength(1);
    // …and the command in it puts the other entry back.
    vi.restoreAllMocks();
    git(dir, "stash", "store", "-m", entry.message, entry.hash);
    expect(stashes(dir).get(entry.hash)).toBe(entry.message);
    for (const [hash, message] of before) expect(stashes(dir).get(hash)).toBe(message);
  });

  it("changes restored but the entry not removable are reported as restored, naming the entry left", async () => {
    const { dir, service } = fixture("drop-fails");
    const before = stashes(dir);
    interpose(service, (args) => {
      if (isStash(args, "drop")) throw Object.assign(new Error("fatal: cannot lock ref 'refs/stash'"), { stderr: "x" });
    });
    expect(await update(service)).toBe("success");
    expect(read(dir, "a.txt")).toBe("a\nmine\n");
    expect(mocks.warnings).toHaveLength(1);
    expect(mocks.warnings[0]).toMatch(/^Local changes were restored, but the stash "On main: Uncommitted changes before Update at [^"]+" \([0-9a-f]{8}\) could not be removed from the stash list: fatal: cannot lock ref/);
    const left = [...stashes(dir)].filter(([hash]) => !before.has(hash));
    expect(left).toHaveLength(1);
    expect(mocks.warnings[0]).toContain(left[0][0].slice(0, 8));
  });

  it("an entry dropped by someone else meanwhile is not restored, and the text says how to apply it", async () => {
    const { dir, service } = fixture("missing");
    const before = stashes(dir);
    interpose(service, (args) => {
      if (args[0] === "rebase") {
        const own = git(dir, "stash", "list", "--format=%gd %gs").split("\n").find((line) => line.includes("Uncommitted changes before Update"));
        if (own) git(dir, "stash", "drop", "-q", own.split(" ")[0]);
      }
    });
    expect(await update(service)).toBe("success");
    expect(read(dir, "a.txt")).toBe("a\n");
    expect(stashes(dir)).toEqual(before);
    expect(mocks.warnings).toHaveLength(1);
    expect(mocks.warnings[0]).toMatch(/^Local changes were not restored: Before update your uncommitted changes were saved to stash "On main: Uncommitted changes before Update at [^"]+" \([0-9a-f]{8}\), but it was not found in the stash list any more\. If the changes are not in the working tree, apply it with: git stash apply [0-9a-f]{40}$/);
    // The command in the text brings them back.
    git(dir, "stash", "apply", "--index", /[0-9a-f]{40}$/.exec(mocks.warnings[0])![0]);
    expect(read(dir, "a.txt")).toBe("a\nmine\n");
  });

  it("an entry that cannot be applied stays in the list and is reported with Git's reason", async () => {
    const { dir, service } = fixture("apply-fails");
    const before = stashes(dir);
    let dirtied = false;
    interpose(service, (args) => {
      if (!dirtied && isStash(args, "apply")) {
        dirtied = true;
        fs.writeFileSync(path.join(dir, "a.txt"), "a\nsomeone else\n");
      }
    });
    expect(await update(service)).toBe("success");
    // Nothing of the stash was applied.
    expect(read(dir, "a.txt")).toBe("a\nsomeone else\n");
    expect(read(dir, "s.txt")).toBeNull();
    expect(git(dir, "status", "--porcelain")).toBe("M a.txt");
    const added = [...stashes(dir)].filter(([hash]) => !before.has(hash));
    expect(added).toHaveLength(1);
    expect(mocks.warnings).toHaveLength(1);
    expect(mocks.warnings[0]).toMatch(/^Local changes were not restored: Before update your uncommitted changes were saved to stash "On main: Uncommitted changes before Update at [^"]+" \([0-9a-f]{8}\)\. .*would be overwritten/s);
    expect(mocks.warnings[0]).toContain(added[0][0].slice(0, 8));
  });

  it("conflicts restore the changes with conflict markers, keep the entry and open the conflicts (not 'not restored')", async () => {
    const { dir, service } = fixture("conflicts", { conflicting: true });
    const before = stashes(dir);
    expect(await update(service)).toBe("success");
    expect(read(dir, "a.txt")).toContain("<<<<<<<");
    expect(git(dir, "ls-files", "-u")).not.toBe("");
    expect([...stashes(dir)].filter(([hash]) => !before.has(hash))).toHaveLength(1);
    expect(mocks.warnings).toEqual([
      "Conflicts were not resolved during unstash. Unstash is not complete, you have unresolved merges in your working tree.",
    ]);
  });

  it("a failed save leaves everything as it was and does not update", async () => {
    const { dir, service } = fixture("store-fails-on-save");
    const before = stashes(dir);
    const head = git(dir, "rev-parse", "HEAD");
    interpose(service, (args) => {
      if (isStash(args, "store") || isStash(args, "push")) throw Object.assign(new Error("fatal: cannot lock ref 'refs/stash'"), { stderr: "x" });
    });
    expect(await update(service)).toBe("error");
    expect(git(dir, "rev-parse", "HEAD")).toBe(head);
    expect(read(dir, "a.txt")).toBe("a\nmine\n");
    expect(git(dir, "diff", "--cached", "--name-only")).toBe("s.txt");
    expect(stashes(dir)).toEqual(before);
    expect(mocks.errors).toEqual([expect.stringMatching(/^Could not save uncommitted changes on update: Could not stash local uncommitted changes: fatal: cannot lock ref/)]);
    expect(mocks.warnings).toEqual([]);
  });

  it("a working tree that cannot be cleaned after storing keeps the entry and names it", async () => {
    const { dir, service } = fixture("reset-fails");
    const before = stashes(dir);
    const head = git(dir, "rev-parse", "HEAD");
    interpose(service, (args) => {
      if (args[0] === "reset" && args.includes("--hard")) throw Object.assign(new Error("fatal: Unable to create '.git/index.lock': File exists."), { stderr: "x" });
    });
    expect(await update(service)).toBe("error");
    expect(git(dir, "rev-parse", "HEAD")).toBe(head);
    expect(read(dir, "a.txt")).toBe("a\nmine\n");
    const added = [...stashes(dir)].filter(([hash]) => !before.has(hash));
    expect(added).toHaveLength(1);
    expect(mocks.errors).toHaveLength(1);
    expect(mocks.errors[0]).toContain("Could not stash local uncommitted changes: fatal: Unable to create '.git/index.lock'");
    expect(mocks.errors[0]).toContain(`The changes were saved to stash "${added[0][1]}" (${added[0][0].slice(0, 8)}) before the working tree could be cleaned`);
  });

  it("an update that fails after the save names the stash the changes are in", async () => {
    const { dir, service } = fixture("update-fails");
    const before = stashes(dir);
    interpose(service, (args) => {
      if (args[0] === "rebase") throw Object.assign(new Error("fatal: something went wrong"), { stderr: "x" });
    });
    expect(await update(service)).toBe("error");
    const added = [...stashes(dir)].filter(([hash]) => !before.has(hash));
    expect(added).toHaveLength(1);
    expect(read(dir, "a.txt")).toBe("a\n");
    expect(mocks.warnings).toEqual([
      `Local changes were not restored: Before update your uncommitted changes were saved to stash "${added[0][1]}" (${added[0][0].slice(0, 8)}).`,
    ]);
  });

  it("the save is exactly `git stash push` (tracked only): index, working tree, untracked, ignored and submodule files", async () => {
    // The same commits in both repositories (fixed dates, one submodule origin).
    Object.assign(process.env, { GIT_AUTHOR_DATE: "2026-10-01T10:00:00Z", GIT_COMMITTER_DATE: "2026-10-01T10:00:00Z" });
    const sub = path.join(base, "sub-origin");
    fs.mkdirSync(sub);
    git(sub, "init", "-q", "-b", "main"); fs.writeFileSync(path.join(sub, "s.txt"), "s\n"); git(sub, "add", "-A"); git(sub, "commit", "-qm", "s");
    const make = (name: string) => {
      const root = path.join(base, name);
      fs.mkdirSync(root);
      const dir = path.join(root, "r");
      fs.mkdirSync(dir);
      git(dir, "init", "-q", "-b", "main");
      for (const file of ["a", "b", "c", "d"]) fs.writeFileSync(path.join(dir, `${file}.txt`), `${file}\n`);
      fs.writeFileSync(path.join(dir, ".gitignore"), "*.log\n");
      git(dir, "add", "-A"); git(dir, "commit", "-qm", "init");
      git(dir, "-c", "protocol.file.allow=always", "submodule", "add", "-q", sub, "sub"); git(dir, "commit", "-qm", "sub");
      fs.writeFileSync(path.join(dir, "a.txt"), "a2\n");
      fs.writeFileSync(path.join(dir, "b.txt"), "b2\n"); git(dir, "add", "b.txt"); fs.writeFileSync(path.join(dir, "b.txt"), "b3\n");
      git(dir, "rm", "-q", "c.txt");
      fs.rmSync(path.join(dir, "d.txt"));
      fs.writeFileSync(path.join(dir, "new.txt"), "new\n"); git(dir, "add", "new.txt");
      fs.writeFileSync(path.join(dir, "untracked.txt"), "u\n");
      fs.writeFileSync(path.join(dir, "x.log"), "l\n");
      fs.writeFileSync(path.join(dir, "sub", "s.txt"), "s2\n");
      git(dir, "config", "submodule.recurse", "true");
      return dir;
    };
    const snapshot = (dir: string) => ({
      status: git(dir, "status", "--porcelain=v1", "--ignored", "-uall"),
      index: git(dir, "ls-files", "-s"),
      files: ["a.txt", "b.txt", "c.txt", "d.txt", "new.txt", "untracked.txt", "x.log", "sub/s.txt"].map((file) => `${file}=${read(dir, file)}`),
      list: git(dir, "stash", "list", "--format=%gs|%s"),
      stashed: git(dir, "diff", "--name-status", "stash@{0}^1", "stash@{0}"),
      stashedIndex: git(dir, "diff", "--name-status", "stash@{0}^1", "stash@{0}^2"),
      parents: git(dir, "rev-list", "--parents", "-n", "1", "stash@{0}").split(" ").length,
    });
    const pushed = make("pushed");
    const saved = make("saved");
    git(pushed, "stash", "push", "-q", "-m", "Uncommitted changes before Update at 1/1/26, 1:00 AM");
    const { saveToStash } = await import("../git/savedStash");
    const stash = await saveToStash(new GitService(saved), "Uncommitted changes before Update at 1/1/26, 1:00 AM");
    delete process.env.GIT_AUTHOR_DATE;
    delete process.env.GIT_COMMITTER_DATE;
    expect(stash?.message).toBe("On main: Uncommitted changes before Update at 1/1/26, 1:00 AM");
    // Even the stash commits are the same.
    expect(stash?.hash).toBe(git(pushed, "rev-parse", "refs/stash"));
    expect(snapshot(saved)).toEqual(snapshot(pushed));
    // The submodule's working tree is left alone (no recursion, also with submodule.recurse=true).
    expect(read(saved, "sub/s.txt")).toBe("s2\n");
    // Only a submodule's working tree differs: nothing to save, as `stash push` says.
    git(saved, "stash", "drop", "-q");
    git(saved, "reset", "-q", "--hard");
    expect(await saveToStash(new GitService(saved), "nothing")).toBeUndefined();
    expect(git(saved, "stash", "list")).toBe("");
  });
});

describe("D20 #3 the same stash lifecycle in Log actions and the Stash tab", () => {
  function logRepo(name: string): { dir: string; service: GitService; pool: Array<{ hash: string; message: string }> } {
    const dir = path.join(base, name);
    fs.mkdirSync(dir);
    git(dir, "init", "-q", "-b", "main");
    git(dir, "config", "commit.gpgsign", "false");
    fs.writeFileSync(path.join(dir, "a.txt"), "a\n"); fs.writeFileSync(path.join(dir, "b.txt"), "b\n");
    git(dir, "add", "-A"); git(dir, "commit", "-qm", "one");
    fs.writeFileSync(path.join(dir, "c.txt"), "c\n"); git(dir, "add", "-A"); git(dir, "commit", "-qm", "two");
    const pool: Array<{ hash: string; message: string }> = [];
    for (let index = 0; index < 10; index++) {
      fs.writeFileSync(path.join(dir, "b.txt"), `b other-${index}\n`);
      pool.push({ hash: git(dir, "stash", "create", `other-${index}`), message: `On main: other-${index}` });
    }
    git(dir, "checkout", "--", "b.txt");
    for (const entry of pool.splice(0, 2)) git(dir, "stash", "store", "-m", entry.message, entry.hash);
    return { dir, service: new GitService(dir), pool };
  }

  it("GitPreservingProcess (drop a commit with local changes): random interleavings keep other entries and restore own changes", async () => {
    for (let seed = 1; seed <= 16; seed++) {
      const { dir, service, pool } = logRepo(`log-${seed}`);
      fs.writeFileSync(path.join(dir, "a.txt"), "a\nmine\n");
      const random = mulberry32(seed * 7919);
      const expected = stashes(dir);
      interpose(service, () => {
        if (random() > 0.4) return;
        const listed = [...stashes(dir).keys()].filter((hash) => expected.has(hash));
        if (pool.length > 0 && (listed.length === 0 || random() < 0.65)) {
          const entry = pool.shift()!;
          git(dir, "stash", "store", "-m", entry.message, entry.hash);
          expected.set(entry.hash, entry.message);
        } else if (listed.length > 0) {
          const hash = listed[Math.floor(random() * listed.length)];
          const ref = git(dir, "stash", "list", "--format=%gd %H").split("\n").find((line) => line.endsWith(hash))!.split(" ")[0];
          git(dir, "stash", "drop", "-q", ref);
          expected.delete(hash);
        }
      });
      const two = git(dir, "rev-parse", "HEAD");
      const { localChanges } = await service.runWithPreservedLocalChanges("drop", () => service.dropCommit(two));
      const context = `seed ${seed}`;
      expect(localChanges, context).toBe("restored");
      expect(read(dir, "c.txt"), context).toBeNull();
      expect(read(dir, "a.txt"), context).toBe("a\nmine\n");
      expect(read(dir, "b.txt"), context).toBe("b\n");
      expect(stashes(dir), context).toEqual(expected);
      vi.restoreAllMocks();
    }
  }, 120_000);

  it("Stash tab Pop and Drop of a selected stash act on that entry when the list shifts after the lookup", async () => {
    const { dir, service, pool } = logRepo("tab");
    fs.writeFileSync(path.join(dir, "a.txt"), "a\nmine\n");
    git(dir, "stash", "push", "-q", "-m", "mine");
    const mine = git(dir, "rev-parse", "refs/stash");
    const entry = pool.shift()!;
    let raced = false;
    interpose(service, (args) => {
      if (!raced && (isStash(args, "pop") || isStash(args, "drop") || isStash(args, "apply"))) {
        raced = true;
        git(dir, "stash", "store", "-m", entry.message, entry.hash);
      }
    });
    expect(await service.stashPop(0, mine)).toBeUndefined();
    expect(read(dir, "a.txt")).toBe("a\nmine\n");
    expect(read(dir, "b.txt")).toBe("b\n");
    expect(stashes(dir).has(mine)).toBe(false);
    expect(stashes(dir).get(entry.hash)).toBe(entry.message);

    vi.restoreAllMocks();
    const second = pool.shift()!;
    git(dir, "stash", "store", "-m", second.message, second.hash);
    raced = false;
    const third = pool.shift()!;
    interpose(service, (args) => {
      if (!raced && isStash(args, "drop")) {
        raced = true;
        git(dir, "stash", "store", "-m", third.message, third.hash);
      }
    });
    await service.stashDrop(0, second.hash);
    expect(raced).toBe(true);
    expect(stashes(dir).has(second.hash)).toBe(false);
    expect(stashes(dir).get(third.hash)).toBe(third.message);
    expect(stashes(dir).get(entry.hash)).toBe(entry.message);

    // Unstash "As new branch" of a selected entry: `stash branch` given its commit, then that entry dropped.
    vi.restoreAllMocks();
    fs.writeFileSync(path.join(dir, "a.txt"), "a\nfor a branch\n");
    git(dir, "stash", "push", "-q", "-m", "branch me");
    const branched = git(dir, "rev-parse", "refs/stash");
    const fourth = pool.shift()!;
    raced = false;
    interpose(service, (args) => {
      if (!raced && isStash(args, "branch")) {
        raced = true;
        git(dir, "stash", "store", "-m", fourth.message, fourth.hash);
      }
    });
    expect(await service.unstash(0, branched, { pop: true, keepIndex: false, branch: "from-stash" })).toBeUndefined();
    expect(raced).toBe(true);
    expect(git(dir, "branch", "--show-current")).toBe("from-stash");
    expect(read(dir, "a.txt")).toBe("a\nfor a branch\n");
    expect(stashes(dir).has(branched)).toBe(false);
    expect(stashes(dir).get(fourth.hash)).toBe(fourth.message);
    expect(stashes(dir).get(entry.hash)).toBe(entry.message);
  });

  it("GitPreservingProcess tells precisely when its entry was dropped elsewhere during the operation", async () => {
    const { dir, service } = logRepo("log-missing");
    fs.writeFileSync(path.join(dir, "a.txt"), "a\nmine\n");
    const two = git(dir, "rev-parse", "HEAD");
    const { localChanges } = await service.runWithPreservedLocalChanges("drop", async () => {
      const own = git(dir, "stash", "list", "--format=%gd %gs").split("\n").find((line) => line.includes("Uncommitted changes before Drop"))!;
      git(dir, "stash", "drop", "-q", own.split(" ")[0]);
      await service.dropCommit(two);
    });
    expect(read(dir, "a.txt")).toBe("a\n");
    expect(localChanges).toEqual({
      kind: "missing",
      warning: expect.stringMatching(/^Local changes were not restored: Before drop your uncommitted changes were saved to stash "On main: Uncommitted changes before Drop at [^"]+" \([0-9a-f]{8}\), but it was not found in the stash list any more\. If the changes are not in the working tree, apply it with: git stash apply [0-9a-f]{40}$/),
    });
  });

  it("popSavedStash still refuses an entry that is gone (by hash) and restores its own one", async () => {
    const { dir, service } = logRepo("gone");
    fs.writeFileSync(path.join(dir, "a.txt"), "first\n");
    git(dir, "stash", "push", "-q", "-m", "first");
    const gone = git(dir, "rev-parse", "refs/stash");
    git(dir, "stash", "drop", "-q");
    await expect(popSavedStash(service, gone)).rejects.toThrow(/not found in the stash list/);
    expect(read(dir, "a.txt")).toBe("a\n");
  });
});
