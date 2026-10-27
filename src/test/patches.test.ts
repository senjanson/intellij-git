import { describe, it, expect, beforeEach, afterEach, vi } from "vitest";
import { execFileSync } from "child_process";
import * as fs from "fs";
import * as os from "os";
import * as path from "path";
import { GitService } from "../git/GitService";
import { isPatch, readPatchFiles } from "../git/patchFiles";
import { applyPatchFiles, describePatchFiles, patchPreview } from "../providers/applyPatch";

// Create Patch / Apply Patch / Apply Patch from Clipboard, checked against real Git.

function git(cwd: string, args: string[]): string {
  return execFileSync("git", args, { cwd, encoding: "utf-8" });
}

let testRoot: string;
let repo: string;
let service: GitService;
const write = (name: string, content: string) => {
  fs.mkdirSync(path.dirname(path.join(repo, name)), { recursive: true });
  fs.writeFileSync(path.join(repo, name), content);
};
const read = (name: string) => fs.readFileSync(path.join(repo, name), "utf-8");

beforeEach(() => {
  testRoot = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "intellij-git-patch-")));
  repo = path.join(testRoot, "repo");
  fs.mkdirSync(repo);
  git(repo, ["init", "-q"]);
  git(repo, ["config", "user.name", "Test User"]);
  git(repo, ["config", "user.email", "test@example.com"]);
  git(repo, ["config", "core.autocrlf", "false"]);
  write("a.txt", "one\ntwo\nthree\n");
  write("src/b.txt", "bee\n");
  git(repo, ["add", "."]);
  git(repo, ["commit", "-q", "-m", "base"]);
  service = new GitService(repo);
});

afterEach(() => {
  fs.rmSync(testRoot, { recursive: true, force: true });
});

describe("readPatchFiles / isPatch", () => {
  it("拆分 git 补丁的文件、状态与改名", () => {
    const files = readPatchFiles([
      "diff --git a/a.txt b/a.txt", "index 1..2 100644", "--- a/a.txt", "+++ b/a.txt", "@@ -1 +1 @@", "-x", "+y",
      "diff --git a/new.txt b/new.txt", "new file mode 100644", "--- /dev/null", "+++ b/new.txt", "@@ -0,0 +1 @@", "+n",
      "diff --git a/gone.txt b/gone.txt", "deleted file mode 100644", "--- a/gone.txt", "+++ /dev/null", "@@ -1 +0,0 @@", "-g",
      "diff --git a/old.txt b/moved.txt", "similarity index 100%", "rename from old.txt", "rename to moved.txt",
      "",
    ].join("\n"));
    expect(files.map(({ path: p, oldPath, status }) => ({ p, oldPath, status }))).toEqual([
      { p: "a.txt", oldPath: undefined, status: "modified" },
      { p: "new.txt", oldPath: undefined, status: "added" },
      { p: "gone.txt", oldPath: undefined, status: "deleted" },
      { p: "moved.txt", oldPath: "old.txt", status: "renamed" },
    ]);
  });

  it("非 git 的 unified diff（diff -u）按 --- 拆分，并去掉时间戳", () => {
    const files = readPatchFiles("--- a/a.txt\t2024-01-01\n+++ b/a.txt\t2024-01-02\n@@ -1 +1 @@\n-x\n+y\n");
    expect(files).toHaveLength(1);
    expect(files[0].path).toBe("a.txt");
  });

  it("剪贴板内容不是补丁时 isPatch 为 false", () => {
    expect(isPatch("just some text\n--- not a header")).toBe(false);
    expect(isPatch("--- a/a.txt\n+++ b/a.txt\n@@ -1 +1 @@\n-x\n+y\n")).toBe(true);
  });
});

describe("createLocalPatch", () => {
  it("未暂存 + 未跟踪文件生成的补丁在干净仓库里能 git apply 还原", async () => {
    write("a.txt", "one\nTWO\nthree\n");
    write("n.txt", "new\nfile");
    const patch = await service.createLocalPatch(["a.txt", "n.txt"], { untracked: ["n.txt"] });
    git(repo, ["checkout", "--", "a.txt"]);
    fs.rmSync(path.join(repo, "n.txt"));
    fs.writeFileSync(path.join(testRoot, "p.patch"), patch);
    git(repo, ["apply", path.join(testRoot, "p.patch")]);
    expect(read("a.txt")).toBe("one\nTWO\nthree\n");
    expect(read("n.txt")).toBe("new\nfile");
  });

  it("Reverse patch 撤销改动；Base path 为子目录时路径相对它", async () => {
    write("a.txt", "one\nTWO\nthree\n");
    write("src/b.txt", "BEE\n");
    const reverse = await service.createLocalPatch(["a.txt"], { reverse: true });
    fs.writeFileSync(path.join(testRoot, "r.patch"), reverse);
    git(repo, ["apply", path.join(testRoot, "r.patch")]);
    expect(read("a.txt")).toBe("one\ntwo\nthree\n");
    const relative = await service.createLocalPatch(["src/b.txt"], { basePath: path.join(repo, "src") });
    expect(relative.toString()).toContain("+++ b/b.txt");
  });

  it("暂存与未暂存混选时取 HEAD ↔ 本地", async () => {
    write("a.txt", "one\nTWO\nthree\n");
    git(repo, ["add", "a.txt"]);
    write("a.txt", "one\nTWO\nTHREE\n");
    const patch = await service.createLocalPatch(["a.txt"], { head: true });
    expect(patch.toString()).toContain("-two");
    expect(patch.toString()).toContain("+THREE");
  });
});

describe("Create Patch of an unversioned binary file", () => {
  it("writes a GIT binary patch that git apply recreates (and, reversed, deletes) byte for byte", async () => {
    const bytes = Buffer.from([0x00, 0xff, 0x10, 0x00, 0xfe, 0x41, 0x0a, 0x00]);
    fs.mkdirSync(path.join(repo, "img"), { recursive: true });
    fs.writeFileSync(path.join(repo, "img", "logo.bin"), bytes);
    const patch = await service.createLocalPatch(["img/logo.bin"], { untracked: ["img/logo.bin"] });
    expect(patch.toString()).toContain("diff --git a/img/logo.bin b/img/logo.bin\nnew file mode 100644\n");
    expect(patch.toString()).toContain("GIT binary patch");
    expect(patch.toString()).not.toContain("Binary files");
    const reverse = await service.createLocalPatch(["img/logo.bin"], { untracked: ["img/logo.bin"], reverse: true });
    expect(reverse.toString()).toContain("deleted file mode 100644");
    fs.rmSync(path.join(repo, "img"), { recursive: true });
    const file = path.join(testRoot, "binary.patch");
    fs.writeFileSync(file, patch);
    git(repo, ["apply", file]);
    expect(fs.readFileSync(path.join(repo, "img", "logo.bin")).equals(bytes)).toBe(true);
    fs.writeFileSync(file, reverse);
    git(repo, ["apply", file]);
    expect(fs.existsSync(path.join(repo, "img", "logo.bin"))).toBe(false);
  });
});

describe("Create Patch of an unversioned symbolic link / executable file", () => {
  it("a link is written as a link (mode 120000, its target as content), an executable file keeps 100755", async () => {
    fs.writeFileSync(path.join(testRoot, "outside.txt"), "SECRET OUTSIDE\n");
    fs.symlinkSync("../outside.txt", path.join(repo, "link"));
    write("run.sh", "#!/bin/sh\necho hi\n");
    fs.chmodSync(path.join(repo, "run.sh"), 0o755);
    write("plain.txt", "plain\n");
    write("empty.txt", "");
    const files = ["link", "run.sh", "plain.txt", "empty.txt"];
    const patch = await service.createLocalPatch(files, { untracked: files });
    expect(patch.toString()).not.toContain("SECRET OUTSIDE");
    expect(patch.toString()).toContain("diff --git a/link b/link\nnew file mode 120000\n");
    expect(patch.toString()).toContain("+../outside.txt\n\\ No newline at end of file\n");
    expect(patch.toString()).toContain("diff --git a/run.sh b/run.sh\nnew file mode 100755\n");
    expect(patch.toString()).toContain("diff --git a/plain.txt b/plain.txt\nnew file mode 100644\n");
    expect(patch.toString()).toContain("diff --git a/empty.txt b/empty.txt\nnew file mode 100644\n");
    const reverse = await service.createLocalPatch(files, { untracked: files, reverse: true });
    expect(reverse.toString()).toContain("deleted file mode 120000");
    expect(reverse.toString()).not.toContain("SECRET OUTSIDE");
    for (const file of files) fs.rmSync(path.join(repo, file));
    const file = path.join(testRoot, "links.patch");
    fs.writeFileSync(file, patch);
    git(repo, ["apply", file]);
    expect(fs.lstatSync(path.join(repo, "link")).isSymbolicLink()).toBe(true);
    expect(fs.readlinkSync(path.join(repo, "link"))).toBe("../outside.txt");
    expect(fs.statSync(path.join(repo, "run.sh")).mode & 0o111).not.toBe(0);
    expect(read("run.sh")).toBe("#!/bin/sh\necho hi\n");
    expect(read("empty.txt")).toBe("");
    fs.writeFileSync(file, reverse);
    git(repo, ["apply", file]);
    expect(fs.existsSync(path.join(repo, "link"))).toBe(false);
    expect(fs.existsSync(path.join(repo, "run.sh"))).toBe(false);
  });

  it("with a Base path above the root the header names the prefixed path, quoted when it has a tab", async () => {
    const name = "t\tab.txt";
    write(name, "q\n");
    const patch = await service.createLocalPatch([name], { untracked: [name], basePath: testRoot });
    expect(patch.toString()).toContain('diff --git "a/repo/t\\tab.txt" "b/repo/t\\tab.txt"\nnew file mode 100644\n');
    expect(patch.toString()).toContain('+++ "b/repo/t\\tab.txt"\n');
    fs.rmSync(path.join(repo, name));
    const file = path.join(testRoot, "tab.patch");
    fs.writeFileSync(file, patch);
    git(testRoot, ["apply", "--unsafe-paths", "--directory=", file]);
    expect(read(name)).toBe("q\n");
  });
});

describe("Apply Patch", () => {
  const patchOf = async (edit: () => void, files: string[]) => {
    edit();
    const patch = await service.createLocalPatch(files);
    git(repo, ["checkout", "--", "."]);
    return patch;
  };

  it("对话框列出文件：缺少 base 的文件无效，Show Diff 给出本地与打补丁后的内容", async () => {
    const patch = await patchOf(() => write("a.txt", "one\nTWO\nthree\n"), ["a.txt"]);
    expect(describePatchFiles(repo, patch)).toEqual([{ path: "a.txt", oldPath: undefined, status: "modified", valid: true }]);
    expect(patchPreview(repo, patch, "a.txt")).toEqual({ before: "one\ntwo\nthree\n", after: "one\nTWO\nthree\n" });
    fs.rmSync(path.join(repo, "a.txt"));
    expect(describePatchFiles(repo, patch)[0].valid).toBe(false);
  });

  it("只应用勾选的文件", async () => {
    const patch = await patchOf(() => {
      write("a.txt", "one\nTWO\nthree\n");
      write("src/b.txt", "BEE\n");
    }, ["a.txt", "src/b.txt"]);
    await expect(applyPatchFiles(service, patch, ["src/b.txt"])).resolves.toEqual([]);
    expect(read("src/b.txt")).toBe("BEE\n");
    expect(read("a.txt")).toBe("one\ntwo\nthree\n");
  });

  it("补丁与本地冲突时用三方合并留下冲突文件，干净应用的文件不留在暂存区", async () => {
    const patch = await patchOf(() => {
      write("a.txt", "one\nTWO\nthree\n");
      write("src/b.txt", "BEE\n");
    }, ["a.txt", "src/b.txt"]);
    write("a.txt", "one\nzwei\nthree\n");
    git(repo, ["commit", "-qam", "local"]);
    await expect(applyPatchFiles(service, patch, ["a.txt", "src/b.txt"])).resolves.toEqual(["a.txt"]);
    expect(read("a.txt")).toContain("<<<<<<<");
    expect(read("src/b.txt")).toBe("BEE\n");
    expect(git(repo, ["status", "--porcelain", "--", "src/b.txt"])).toBe(" M src/b.txt\n");
  });

  it("三方合并后恢复操作前的暂存状态：已暂存内容保留，原本不在暂存区的新增文件不被暂存", async () => {
    const lines = (first: string, last: string) => [first, "2", "3", "4", "5", "6", "7", "8", "9", last].join("\n") + "\n";
    write("c.txt", lines("1", "10"));
    git(repo, ["add", "c.txt"]);
    git(repo, ["commit", "-qm", "c"]);
    const patch = await patchOf(() => {
      write("a.txt", "one\nTWO\nthree\n");
      write("c.txt", lines("1", "TEN"));
    }, ["a.txt", "c.txt"]);
    write("new.txt", "fresh\n");
    git(repo, ["add", "-N", "new.txt"]);
    const withNew = Buffer.concat([patch, await service.createLocalPatch(["new.txt"])]);
    git(repo, ["rm", "-q", "--cached", "new.txt"]);
    fs.rmSync(path.join(repo, "new.txt"));
    // a.txt conflicts; c.txt has a staged edit (index == work tree) the patch applies cleanly on top of.
    write("a.txt", "one\nzwei\nthree\n");
    git(repo, ["commit", "-qam", "local"]);
    write("c.txt", lines("ONE", "10"));
    git(repo, ["add", "c.txt"]);
    const stagedBlob = git(repo, ["rev-parse", ":c.txt"]).trim();
    const files = readPatchFiles(withNew).map((file) => file.path);
    expect(files).toEqual(["a.txt", "c.txt", "new.txt"]);
    await expect(applyPatchFiles(service, withNew, files)).resolves.toEqual(["a.txt"]);
    expect(read("c.txt")).toBe(lines("ONE", "TEN"));
    // The staged edit is still staged (it used to be reset away); the patch is a local change only.
    expect(git(repo, ["rev-parse", ":c.txt"]).trim()).toBe(stagedBlob);
    expect(git(repo, ["status", "--porcelain", "--", "c.txt", "new.txt"])).toBe("MM c.txt\n?? new.txt\n");
    expect(read("new.txt")).toBe("fresh\n");
    expect(git(repo, ["ls-files", "-u", "--", "a.txt"])).not.toBe("");
  });
  it("文件名含制表符的冲突文件按 -z 识别：保持未合并，不被恢复的 stage 0 清掉", async () => {
    const name = "tab\tname.txt";
    write(name, "one\ntwo\nthree\n");
    git(repo, ["add", "--", name]);
    git(repo, ["commit", "-qm", "tab"]);
    const patch = await patchOf(() => write(name, "one\nTWO\nthree\n"), [name]);
    expect(readPatchFiles(patch).map((file) => file.path)).toEqual([name]);
    write(name, "one\nzwei\nthree\n");
    git(repo, ["commit", "-qam", "local"]);
    await expect(applyPatchFiles(service, patch, [name])).resolves.toEqual([name]);
    expect(read(name)).toContain("<<<<<<<");
    // Still unmerged (stages 1-3), so it is listed as a conflict and goes to the merge window.
    expect(git(repo, ["ls-files", "-u", "-z", "--", name]).split("\0").filter(Boolean)).toHaveLength(3);
    expect(git(repo, ["ls-files", "-s", "-z", "--", name])).not.toMatch(/ 0\t/);
  });

  it("恢复暂存状态失败时报告错误而不是吞掉，冲突文件仍交给合并窗口", async () => {
    const patch = await patchOf(() => {
      write("a.txt", "one\nTWO\nthree\n");
      write("src/b.txt", "BEE\n");
    }, ["a.txt", "src/b.txt"]);
    write("a.txt", "one\nzwei\nthree\n");
    git(repo, ["commit", "-qam", "local"]);
    const original = service.git.bind(service);
    vi.spyOn(service, "git").mockImplementation(async (args: string[], ...rest: any[]) => {
      if (args[0] === "update-index") throw new Error("index.lock exists");
      return original(args, ...rest);
    });
    const error = await applyPatchFiles(service, patch, ["a.txt", "src/b.txt"]).then(() => undefined, (e) => e);
    expect(error?.message).toMatch(/staged state .* could not be restored: index\.lock exists/);
    expect(error?.conflicts).toEqual(["a.txt"]);
  });

  it("补丁无法三方合并且恢复暂存状态失败时，错误信息包含恢复失败", async () => {
    const patch = await patchOf(() => write("a.txt", "one\nTWO\nthree\n"), ["a.txt"]);
    write("a.txt", "completely\ndifferent\n");
    git(repo, ["commit", "-qam", "local"]);
    // --3way fails outright (no conflicts left), then putting the index back fails too.
    const original = service.git.bind(service);
    vi.spyOn(service, "git").mockImplementation(async (args: string[], ...rest: any[]) => {
      if (args[0] === "apply" && args[1] === "--3way") throw new Error("3way failed");
      if (args[0] === "update-index") throw new Error("index.lock exists");
      return original(args, ...rest);
    });
    await expect(applyPatchFiles(service, patch, ["a.txt"])).rejects.toThrow(/could not be restored: index\.lock exists/);
  });
});
