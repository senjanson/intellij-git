import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { execFileSync } from "node:child_process";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";

// D25 #1 / #3 (real Git): a check of the real index followed by a write of it is made in Git's own
// index lock (index.lock created exclusively, the new index renamed over the index) — not only in
// the extension's lock. Another Git process (a terminal) cannot change the index between the check
// and the write: it is refused ("index.lock: File exists"), never overwritten without a word.

let testRoot: string;
let repo: string;
const git = (cwd: string, ...args: string[]) => execFileSync("git", args, { cwd, encoding: "utf8" });
/** Another Git process (the terminal): its outcome, never thrown. */
function external(cwd: string, args: string[], input?: string): { ok: boolean; error?: string } {
  try {
    execFileSync("git", args, { cwd, input, stdio: ["pipe", "pipe", "pipe"] });
    return { ok: true };
  } catch (error: any) {
    return { ok: false, error: String(error?.stderr ?? error?.message ?? error) };
  }
}
/** Another Git process stages `text` as f.txt (hash-object + update-index). */
function externalStage(cwd: string, text: string, file = "f.txt") {
  const blob = execFileSync("git", ["hash-object", "-w", "--stdin"], { cwd, input: text, encoding: "utf8" }).trim();
  return external(cwd, ["update-index", "--cacheinfo", `100644,${blob},${file}`]);
}
const staged = (cwd: string, file = "f.txt") => git(cwd, "show", `:${file}`);

beforeAll(() => {
  Object.assign(process.env, {
    GIT_CONFIG_GLOBAL: os.devNull, GIT_CONFIG_NOSYSTEM: "1",
    GIT_AUTHOR_NAME: "T", GIT_AUTHOR_EMAIL: "t@example.com", GIT_COMMITTER_NAME: "T", GIT_COMMITTER_EMAIL: "t@example.com",
  });
});

beforeEach(() => {
  testRoot = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "intellij-git-d25-lock-")));
  repo = path.join(testRoot, "repo");
  fs.mkdirSync(repo);
  git(repo, "init", "-q", "-b", "main");
  git(repo, "config", "commit.gpgsign", "false");
  git(repo, "config", "core.autocrlf", "false");
  fs.writeFileSync(path.join(repo, "f.txt"), "a\n");
  git(repo, "add", "-A");
  git(repo, "commit", "-qm", "base");
});

afterEach(() => {
  vi.restoreAllMocks();
  fs.rmSync(testRoot, { recursive: true, force: true });
});

async function services() {
  const module = await import("../git/GitService");
  const { verbatim } = await import("../git/contentFidelity");
  return { ...module, verbatim };
}

/** `during` runs once, right after the first `ls-files` that follows a blob write (writeIndexContent's check). */
function afterCheck(service: any, during: () => void): { fired: () => boolean } {
  const original = service.git.bind(service);
  let armed = false;
  let fired = false;
  vi.spyOn(service, "git").mockImplementation(async (args: any, ...rest: any[]) => {
    const output = await original(args, ...rest);
    if (args[0] === "hash-object") armed = true;
    else if (armed && !fired && args[0] === "ls-files") {
      fired = true;
      during();
    }
    return output;
  });
  return { fired: () => fired };
}

describe("D25 #1 (A): writeIndexContent checks and writes in Git's index lock", () => {
  it("another Git process staging the file between the check and the write is refused, not overwritten", async () => {
    const { GitService, verbatim } = await services();
    const service = new GitService(repo);
    let outcome: { ok: boolean; error?: string } | undefined;
    const hook = afterCheck(service, () => { outcome = externalStage(repo, "external\n"); });
    await service.writeIndexContent("f.txt", verbatim(Buffer.from("mine\n")), git(repo, "rev-parse", ":f.txt").trim());
    expect(hook.fired()).toBe(true);
    // Never both: the other process's change accepted and then written over.
    if (outcome!.ok) expect(staged(repo)).toBe("external\n");
    expect(outcome!.ok).toBe(false);
    expect(outcome!.error).toMatch(/index\.lock': File exists/);
    expect(staged(repo)).toBe("mine\n");
    expect(fs.existsSync(path.join(repo, ".git", "index.lock"))).toBe(false);
  });

  it("returns the blob it wrote (the version the caller knows the entry has)", async () => {
    const { GitService, verbatim } = await services();
    const blob = await new GitService(repo).writeIndexContent("f.txt", verbatim(Buffer.from("mine\n")), git(repo, "rev-parse", ":f.txt").trim());
    expect(blob).toBe(git(repo, "rev-parse", ":f.txt").trim());
  });

  it("an index.lock of another process: Git's refusal, nothing written, the lock left alone", async () => {
    const { GitService, IndexLockedError, verbatim } = await services();
    const lock = path.join(repo, ".git", "index.lock");
    fs.writeFileSync(lock, "theirs");
    const error = await new GitService(repo).writeIndexContent("f.txt", verbatim(Buffer.from("mine\n")), git(repo, "rev-parse", ":f.txt").trim()).then(() => undefined, (e) => e);
    expect(error).toBeInstanceOf(IndexLockedError);
    expect(error.message).toMatch(/^Unable to create '.*index\.lock': File exists\.\n\nAnother git process seems to be running in this repository/);
    expect(fs.readFileSync(lock, "utf8")).toBe("theirs");
    fs.rmSync(lock);
    expect(staged(repo)).toBe("a\n");
  });

  it("its lock removed and another process's created meanwhile: that lock is neither renamed over the index nor removed", async () => {
    const { GitService, verbatim } = await services();
    const service = new GitService(repo);
    const lock = path.join(repo, ".git", "index.lock");
    afterCheck(service, () => {
      fs.rmSync(lock, { force: true });
      fs.writeFileSync(lock, "theirs");
    });
    await expect(service.writeIndexContent("f.txt", verbatim(Buffer.from("mine\n")), git(repo, "rev-parse", ":f.txt").trim())).rejects.toThrow(/removed by another process/);
    expect(fs.readFileSync(lock, "utf8")).toBe("theirs");
    fs.rmSync(lock);
    expect(staged(repo)).toBe("a\n");
  });

  it("a split index (core.splitIndex) is refused, not written as a copy", async () => {
    const { GitService, verbatim } = await services();
    git(repo, "update-index", "--split-index");
    const before = fs.readFileSync(path.join(repo, ".git", "index"));
    await expect(new GitService(repo).writeIndexContent("f.txt", verbatim(Buffer.from("mine\n")), git(repo, "rev-parse", ":f.txt").trim())).rejects.toThrow(/split index/);
    expect(fs.readFileSync(path.join(repo, ".git", "index")).equals(before)).toBe(true);
    expect(fs.existsSync(path.join(repo, ".git", "index.lock"))).toBe(false);
    expect(staged(repo)).toBe("a\n");
  });

  it("a linked worktree: its own index is written (its Git directory), the main one's is not", async () => {
    const { GitService, verbatim } = await services();
    const linked = path.join(testRoot, "linked");
    git(repo, "worktree", "add", "-q", "-b", "side", linked);
    const blob = await new GitService(linked).writeIndexContent("f.txt", verbatim(Buffer.from("linked\n")), git(linked, "rev-parse", ":f.txt").trim());
    expect(staged(linked)).toBe("linked\n");
    expect(git(linked, "rev-parse", ":f.txt").trim()).toBe(blob);
    expect(staged(repo)).toBe("a\n");
    expect(fs.existsSync(path.join(repo, ".git", "worktrees", "linked", "index.lock"))).toBe(false);
  });
});

describe("D25 #3: syncIndexWithHead updates the staging area only while it is what the commit left", () => {
  async function partialCommit() {
    const { GitService, IndexNotSyncedError, verbatim } = await services();
    const service = new GitService(repo);
    fs.writeFileSync(path.join(repo, "f.txt"), "a\nb\n");
    const original = service.git.bind(service);
    let blocked = true;
    vi.spyOn(service, "git").mockImplementation(async (args: any, ...rest: any[]) => {
      if (blocked && args[0] === "reset") throw new Error("fatal: Unable to create 'index.lock': File exists.");
      return original(args, ...rest);
    });
    const error: any = await service.commit("m", false, false, { only: [], partial: { "f.txt": verbatim(Buffer.from("a\nb\n")) } }).then(() => undefined, (e) => e);
    blocked = false;
    vi.restoreAllMocks();
    expect(error).toBeInstanceOf(IndexNotSyncedError);
    return { service, error };
  }

  it("the IndexNotSyncedError has the commit and the staged entries the warning is about", async () => {
    const { error } = await partialCommit();
    expect(error.state.head).toBe(git(repo, "rev-parse", "HEAD").trim());
    expect(error.state.entries.get("f.txt")).toMatch(new RegExp(`^100644 ${git(repo, "rev-parse", ":f.txt").trim()} 0$`));
  });

  it("staged again since: StagingAreaChangedError, the new staged content stays", async () => {
    const { StagingAreaChangedError } = await services();
    const { service, error } = await partialCommit();
    fs.writeFileSync(path.join(repo, "f.txt"), "restaged\n");
    git(repo, "add", "f.txt");
    const again = await service.syncIndexWithHead(error.paths, error.state).then(() => undefined, (e) => e);
    expect(again).toBeInstanceOf(StagingAreaChangedError);
    expect(again.changed).toEqual(["f.txt"]);
    expect(staged(repo)).toBe("restaged\n");
  });

  it("HEAD moved since: nothing is reset", async () => {
    const { StagingAreaChangedError } = await services();
    const { service, error } = await partialCommit();
    git(repo, "commit", "-q", "--allow-empty", "-m", "another");
    const again = await service.syncIndexWithHead(error.paths, error.state).then(() => undefined, (e) => e);
    expect(again).toBeInstanceOf(StagingAreaChangedError);
    expect(again.headMoved).toBe(true);
    expect(staged(repo)).toBe("a\n");
  });

  it("unchanged (the control): the entries become HEAD's", async () => {
    const { service, error } = await partialCommit();
    await service.syncIndexWithHead(error.paths, error.state);
    expect(staged(repo)).toBe("a\nb\n");
  });

  it("staged by another Git tool while the partial commit ran: the update right after the commit leaves it (not synced, said so)", async () => {
    const { GitService, IndexNotSyncedError, verbatim } = await services();
    const service = new GitService(repo);
    fs.writeFileSync(path.join(repo, "f.txt"), "a\nb\n");
    const original = service.git.bind(service);
    let outcome: { ok: boolean; error?: string } | undefined;
    vi.spyOn(service, "git").mockImplementation(async (args: any, ...rest: any[]) => {
      const output = await original(args, ...rest);
      // The commit (from a temporary index) is made; meanwhile the terminal stages f.txt.
      if (!outcome && args[0] === "commit") outcome = externalStage(repo, "external\n");
      return output;
    });
    const error: any = await service.commit("m", false, false, { only: [], partial: { "f.txt": verbatim(Buffer.from("a\nb\n")) } }).then(() => undefined, (e) => e);
    vi.restoreAllMocks();
    expect(outcome?.ok).toBe(true);
    expect(git(repo, "show", "HEAD:f.txt")).toBe("a\nb\n");
    expect(error).toBeInstanceOf(IndexNotSyncedError);
    expect(error.reason).toMatch(/the staged version of 'f\.txt' changed since the commit/);
    expect(staged(repo)).toBe("external\n");
  });

  it("another Git process staging the file between the check and the reset is refused", async () => {
    const { service, error } = await partialCommit();
    const original = service.git.bind(service);
    let outcome: { ok: boolean; error?: string } | undefined;
    vi.spyOn(service, "git").mockImplementation(async (args: any, ...rest: any[]) => {
      const output = await original(args, ...rest);
      if (!outcome && args[0] === "ls-files") outcome = externalStage(repo, "external\n");
      return output;
    });
    await service.syncIndexWithHead(error.paths, error.state);
    vi.restoreAllMocks();
    if (outcome!.ok) expect(staged(repo)).toBe("external\n");
    expect(outcome!.ok).toBe(false);
    expect(staged(repo)).toBe("a\nb\n");
  });
});

describe("D25 #1 (same kind): Apply Patch puts the staged state back in Git's index lock", () => {
  it("another Git process staging a patched file while git apply --3way runs is refused, not put back over", async () => {
    const { GitService } = await services();
    const { applyPatchFiles } = await import("../providers/applyPatch");
    const service = new GitService(repo);
    fs.writeFileSync(path.join(repo, "f.txt"), "one\ntwo\nthree\n");
    fs.writeFileSync(path.join(repo, "g.txt"), "g\n");
    git(repo, "add", "-A");
    git(repo, "commit", "-qm", "files");
    fs.writeFileSync(path.join(repo, "f.txt"), "one\nTWO\nthree\n");
    fs.writeFileSync(path.join(repo, "g.txt"), "G\n");
    const patch = await service.createLocalPatch(["f.txt", "g.txt"]);
    git(repo, "checkout", "--", ".");
    fs.writeFileSync(path.join(repo, "f.txt"), "one\nzwei\nthree\n");
    git(repo, "commit", "-qam", "local");
    const original = service.git.bind(service);
    let outcome: { ok: boolean; error?: string } | undefined;
    vi.spyOn(service, "git").mockImplementation(async (args: any, ...rest: any[]) => {
      try {
        return await original(args, ...rest);
      } finally {
        // (git apply --3way exits non-zero when it leaves conflicts)
        if (!outcome && args[0] === "apply" && args.includes("--3way")) outcome = externalStage(repo, "external\n", "g.txt");
      }
    });
    const conflicts = await applyPatchFiles(service, patch, ["f.txt", "g.txt"]).catch((e) => e);
    vi.restoreAllMocks();
    expect(conflicts).toEqual(["f.txt"]);
    if (outcome!.ok) expect(staged(repo, "g.txt")).toBe("external\n");
    expect(outcome!.ok).toBe(false);
    // The patch only changed the local file; its staged version is the one from before.
    expect(staged(repo, "g.txt")).toBe("g\n");
    expect(fs.readFileSync(path.join(repo, "g.txt"), "utf8")).toBe("G\n");
  });
});
