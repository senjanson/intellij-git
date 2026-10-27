import { describe, it, expect, beforeEach, afterEach, vi } from "vitest";
import * as fs from "fs";
import * as os from "os";
import * as path from "path";
import { ShelfManager } from "../git/ShelfManager";
import { FileChange } from "../types";

// ── Mock GitService ──────────────────────────────────────────────────────────
function makeMockGitService(workspaceRoot: string) {
  return {
    workspaceRoot,
    getStatus: vi.fn().mockResolvedValue({ staged: [], unstaged: [] }),
    getShelfPatch: vi.fn().mockResolvedValue("diff --git a/file.ts b/file.ts\n--- a\n+++ b\n@@ -1 +1 @@\n-old\n+new"),
    resetFileToHead: vi.fn().mockResolvedValue(undefined),
    git: vi.fn().mockResolvedValue(""),
  } as any;
}

function makeTempGitRepo(): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "shelf-test-"));
  fs.mkdirSync(path.join(dir, ".git"), { recursive: true });
  return dir;
}

function cleanup(dir: string): void {
  fs.rmSync(dir, { recursive: true, force: true });
}

describe("ShelfManager", () => {
  let workspaceRoot: string;
  let gitService: ReturnType<typeof makeMockGitService>;
  let manager: ShelfManager;

  beforeEach(() => {
    workspaceRoot = makeTempGitRepo();
    gitService = makeMockGitService(workspaceRoot);
    manager = new ShelfManager(gitService, workspaceRoot);
  });

  afterEach(() => {
    cleanup(workspaceRoot);
  });

  // ── getEntries ───────────────────────────────────────────
  it("初始状态没有 shelf 条目", () => {
    expect(manager.getEntries()).toHaveLength(0);
  });

  it("getEntries 跳过损坏的 JSON 文件", () => {
    const shelfDir = path.join(workspaceRoot, ".git", "intellij-git", "shelf");
    fs.mkdirSync(shelfDir, { recursive: true });
    fs.writeFileSync(path.join(shelfDir, "bad.json"), "not json", "utf-8");
    expect(manager.getEntries()).toHaveLength(0);
  });

  // ── shelveFiles — patch 类型 ─────────────────────────────
  it("shelveFiles 创建 shelf 条目（patch 类型）", async () => {
    // 模拟 modified 文件
    gitService.getStatus.mockResolvedValue({
      staged: [],
      unstaged: [{ path: "src/a.ts", status: "modified", staged: false } as FileChange],
    });
    const entry = await manager.shelveFiles(["src/a.ts"], "My Shelf");
    expect(entry.name).toBe("My Shelf");
    expect(entry.patches["src/a.ts"]).toBeDefined();
    expect(entry.patches["src/a.ts"].kind).toBe("patch");
    // 持久化到磁盘
    expect(manager.getEntries()).toHaveLength(1);
  });

  it("shelveFiles 后调用 resetFileToHead 还原工作区", async () => {
    gitService.getStatus.mockResolvedValue({
      staged: [],
      unstaged: [{ path: "src/b.ts", status: "modified", staged: false } as FileChange],
    });
    await manager.shelveFiles(["src/b.ts"], "S");
    expect(gitService.resetFileToHead).toHaveBeenCalledWith("src/b.ts");
  });

  it("shelveFiles 没有 diff 时跳过该文件", async () => {
    gitService.getStatus.mockResolvedValue({
      staged: [],
      unstaged: [{ path: "empty.ts", status: "modified", staged: false } as FileChange],
    });
    gitService.getShelfPatch.mockResolvedValue(null);
    await expect(manager.shelveFiles(["empty.ts"], "Empty")).rejects.toThrow(
      "No changes could be shelved",
    );
    expect(manager.getEntries()).toHaveLength(0);
    expect(gitService.resetFileToHead).not.toHaveBeenCalled();
  });

  // ── shelveFiles — untracked 类型 ─────────────────────────
  it("shelveFiles untracked 文件存储内容并删除源文件", async () => {
    const filePath = "new-file.txt";
    const absPath = path.join(workspaceRoot, filePath);
    fs.writeFileSync(absPath, "hello world", "utf-8");

    gitService.getStatus.mockResolvedValue({
      staged: [],
      unstaged: [{ path: filePath, status: "untracked", staged: false } as FileChange],
    });

    const entry = await manager.shelveFiles([filePath], "Untracked");
    expect(entry.patches[filePath].kind).toBe("untracked");
    const untrackedPatch = entry.patches[filePath];
    if (untrackedPatch.kind !== "untracked") {
      throw new Error("Expected untracked patch entry");
    }
    expect(untrackedPatch.encoding).toBe("utf-8");
    expect(untrackedPatch.content).toBe("hello world");
    // 源文件被删除
    expect(fs.existsSync(absPath)).toBe(false);
  });

  it("shelveFiles untracked 二进制文件用 base64 编码", async () => {
    const filePath = "binary.bin";
    const absPath = path.join(workspaceRoot, filePath);
    // 写入包含 NUL 字节的 buffer
    const buf = Buffer.from([0x00, 0x01, 0x02, 0x03]);
    fs.writeFileSync(absPath, buf);

    gitService.getStatus.mockResolvedValue({
      staged: [],
      unstaged: [{ path: filePath, status: "untracked", staged: false } as FileChange],
    });

    const entry = await manager.shelveFiles([filePath], "Binary");
    const binaryPatch = entry.patches[filePath];
    if (binaryPatch.kind !== "untracked") {
      throw new Error("Expected untracked patch entry");
    }
    expect(binaryPatch.encoding).toBe("base64");
    expect(binaryPatch.content).toBe(buf.toString("base64"));
  });

  it("shelveFiles 捕获阶段失败时不会写入部分条目", async () => {
    gitService.getStatus.mockResolvedValue({
      staged: [],
      unstaged: [
        { path: "ok.ts", status: "modified", staged: false } as FileChange,
        { path: "bad.ts", status: "modified", staged: false } as FileChange,
      ],
    });
    gitService.getShelfPatch.mockImplementation(async (filePath: string) => {
      if (filePath === "bad.ts") {
        throw new Error("git diff failed");
      }
      return "diff --git a/ok.ts b/ok.ts\n--- a/ok.ts\n+++ b/ok.ts\n@@ -1 +1 @@\n-old\n+new";
    });

    await expect(manager.shelveFiles(["ok.ts", "bad.ts"], "Atomic")).rejects.toThrow(
      "Failed to capture shelved changes for: bad.ts",
    );
    expect(manager.getEntries()).toHaveLength(0);
    expect(gitService.resetFileToHead).not.toHaveBeenCalled();
  });

  it("shelveFiles 回滚工作区失败时保留 shelf 作为恢复副本", async () => {
    gitService.getStatus.mockResolvedValue({
      staged: [],
      unstaged: [
        { path: "a.ts", status: "modified", staged: false } as FileChange,
        { path: "b.ts", status: "modified", staged: false } as FileChange,
      ],
    });
    gitService.resetFileToHead.mockImplementation(async (filePath: string) => {
      if (filePath === "b.ts") {
        throw new Error("reset failed");
      }
    });

    await expect(manager.shelveFiles(["a.ts", "b.ts"], "Rollback")).rejects.toThrow(
      "Failed to shelve changes for: b.ts",
    );
    expect(manager.getEntries()).toHaveLength(1);
    expect(gitService.git).toHaveBeenCalledWith(
      expect.arrayContaining(["apply", expect.stringContaining(".patch")]),
    );
  });

  it("补偿恢复也失败时保留全部 patch 并报告恢复入口", async () => {
    gitService.resetFileToHead.mockResolvedValueOnce(undefined).mockRejectedValueOnce(new Error("reset failed"));
    gitService.git.mockRejectedValue(new Error("restore failed"));
    await expect(manager.shelveFiles(["a.ts", "b.ts"], "Recovery")).rejects.toThrow("Could not restore: a.ts");
    expect(Object.keys(manager.getEntries()[0].patches)).toEqual(["a.ts", "b.ts"]);
  });

  it("未跟踪的非 UTF-8 文件即使无 NUL 也无损往返，保留执行权限", async () => {
    const bytes = Buffer.from([0xff, 0xfe, 0x61]);
    const target = path.join(workspaceRoot, "executable");
    fs.writeFileSync(target, bytes, { mode: 0o751 });
    gitService.getStatus.mockResolvedValue({ staged: [], unstaged: [{ path: "executable", status: "untracked", staged: false }] });
    const entry = await manager.shelveFiles(["executable", "executable"], "bytes");
    await manager.unshelve(entry.id);
    expect(fs.readFileSync(target)).toEqual(bytes);
    expect(fs.statSync(target).mode & 0o777).toBe(0o751);
  });

  it("未跟踪符号链接恢复为链接，不捕获或删除链接目标", async () => {
    const target = path.join(workspaceRoot, "link");
    fs.symlinkSync("missing-target", target);
    gitService.getStatus.mockResolvedValue({ staged: [], unstaged: [{ path: "link", status: "untracked", staged: false }] });
    const entry = await manager.shelveFiles(["link"], "link");
    await manager.unshelve(entry.id);
    expect(fs.lstatSync(target).isSymbolicLink()).toBe(true);
    expect(fs.readlinkSync(target)).toBe("missing-target");
  });

  it("预检 await 期间出现同名文件时不会覆盖", async () => {
    const target = path.join(workspaceRoot, "new.txt");
    fs.writeFileSync(target, "shelved");
    gitService.getStatus.mockResolvedValue({ staged: [], unstaged: [{ path: "new.txt", status: "untracked", staged: false }] });
    const entry = await manager.shelveFiles(["new.txt", "tracked.ts"], "race");
    gitService.git.mockImplementation(async (args: string[]) => {
      if (args.includes("--check")) fs.writeFileSync(target, "new user data");
      return "";
    });
    await expect(manager.unshelve(entry.id)).rejects.toThrow("Failed to apply");
    expect(fs.readFileSync(target, "utf8")).toBe("new user data");
    expect(manager.getEntry(entry.id)).not.toBeNull();
  });

  it("后续 patch 失败时，回滚不删除用户刚改过的恢复文件", async () => {
    const target = path.join(workspaceRoot, "new.txt");
    fs.writeFileSync(target, "shelved");
    gitService.getStatus.mockResolvedValue({ staged: [], unstaged: [{ path: "new.txt", status: "untracked", staged: false }] });
    const entry = await manager.shelveFiles(["new.txt", "tracked.ts"], "race");
    gitService.git.mockImplementation(async (args: string[]) => {
      if (!args.includes("--check")) {
        fs.writeFileSync(target, "edited after restore");
        throw new Error("apply failed");
      }
      return "";
    });
    await expect(manager.unshelve(entry.id)).rejects.toThrow("Failed to rollback");
    expect(fs.readFileSync(target, "utf8")).toBe("edited after restore");
    expect(manager.getEntry(entry.id)).not.toBeNull();
  });

  it("跨 manager 共享队列，进行中不可删除恢复副本且同毫秒 id 不碰撞", async () => {
    const first = await manager.shelveFiles(["a.ts"], "First");
    const secondManager = new ShelfManager(gitService, workspaceRoot);
    let release!: () => void;
    const barrier = new Promise<void>((resolve) => { release = resolve; });
    gitService.git.mockImplementationOnce(async () => { await barrier; return ""; });
    const pending = manager.unshelve(first.id, false);
    expect(() => secondManager.deleteEntry(first.id)).toThrow("in progress");
    const queued = secondManager.shelveFiles(["b.ts"], "Second");
    release();
    await pending;
    const second = await queued;
    expect(second.id).not.toBe(first.id);
    expect(manager.getEntries()).toHaveLength(2);
  });

  it("有效 JSON 但错误结构的条目被隔离，不影响列表", () => {
    const shelfDir = path.join(workspaceRoot, ".git", "intellij-git", "shelf");
    fs.mkdirSync(shelfDir, { recursive: true });
    fs.writeFileSync(path.join(shelfDir, "bad.json"), "null");
    expect(manager.getEntries()).toEqual([]);
    expect(manager.getEntry("bad")).toBeNull();
  });

  it("同路径暂存删除和新文件不被当成单一未跟踪文件 shelve", async () => {
    const target = path.join(workspaceRoot, "replaced.txt");
    fs.writeFileSync(target, "new data");
    gitService.getStatus.mockResolvedValue({
      staged: [{ path: "replaced.txt", status: "deleted", staged: true }],
      unstaged: [{ path: "replaced.txt", status: "untracked", staged: false }],
    });
    await expect(manager.shelveFiles(["replaced.txt"], "both")).rejects.toThrow("staged deletion");
    expect(fs.readFileSync(target, "utf8")).toBe("new data");
    expect(manager.getEntries()).toHaveLength(0);
  });

  it("捕获期间执行位改变时保留当前文件和恢复副本", async () => {
    const target = path.join(workspaceRoot, "script");
    fs.writeFileSync(target, "run", { mode: 0o644 });
    gitService.getStatus.mockResolvedValue({ staged: [], unstaged: [{ path: "script", status: "untracked", staged: false }] });
    gitService.getShelfPatch.mockImplementation(async () => { fs.chmodSync(target, 0o755); return "patch"; });
    await expect(manager.shelveFiles(["script", "tracked"], "mode")).rejects.toThrow("retained for recovery");
    expect(fs.statSync(target).mode & 0o777).toBe(0o755);
    expect(fs.readFileSync(target, "utf8")).toBe("run");
  });

  // ── unshelve ─────────────────────────────────────────────
  it("unshelve patch 类型调用 git apply", async () => {
    gitService.getStatus.mockResolvedValue({
      staged: [],
      unstaged: [{ path: "f.ts", status: "modified", staged: false } as FileChange],
    });
    const entry = await manager.shelveFiles(["f.ts"], "To Restore");
    await manager.unshelve(entry.id, false);
    expect(gitService.git).toHaveBeenCalledWith(
      expect.arrayContaining(["apply", expect.stringContaining(".patch")]),
    );
  });

  it("unshelve removeFromShelf=true 后条目变为 Already Unshelved（recycled），不删除", async () => {
    gitService.getStatus.mockResolvedValue({
      staged: [],
      unstaged: [{ path: "del.ts", status: "modified", staged: false } as FileChange],
    });
    const entry = await manager.shelveFiles(["del.ts"], "Delete Me");
    await manager.unshelve(entry.id, true);
    const entries = manager.getEntries();
    expect(entries).toHaveLength(1);
    expect(entries[0]).toMatchObject({ id: entry.id, recycled: true });
  });

  it("只 unshelve 部分文件并移除：剩余文件留在原条目，已应用的进 recycled 副本", async () => {
    gitService.getStatus.mockResolvedValue({
      staged: [],
      unstaged: [
        { path: "a.ts", status: "modified", staged: false } as FileChange,
        { path: "b.ts", status: "modified", staged: false } as FileChange,
      ],
    });
    const entry = await manager.shelveFiles(["a.ts", "b.ts"], "Two");
    gitService.git.mockClear();
    await manager.unshelve(entry.id, true, ["a.ts"]);
    const applyCalls = gitService.git.mock.calls.filter((call: string[][]) => call[0][0] === "apply" && call[0][1] !== "--check");
    expect(applyCalls).toHaveLength(1);
    const original = manager.getEntry(entry.id)!;
    expect(Object.keys(original.patches)).toEqual(["b.ts"]);
    expect(original.files.map((file) => file.path)).toEqual(["b.ts"]);
    expect(original.recycled).toBeFalsy();
    const copy = manager.getEntries().find((candidate) => candidate.id !== entry.id)!;
    expect(copy).toMatchObject({ name: "Two", recycled: true });
    expect(Object.keys(copy.patches)).toEqual(["a.ts"]);
  });

  it("只 unshelve 部分文件但不移除（Unshelve）时条目不变", async () => {
    gitService.getStatus.mockResolvedValue({
      staged: [],
      unstaged: [
        { path: "a.ts", status: "modified", staged: false } as FileChange,
        { path: "b.ts", status: "modified", staged: false } as FileChange,
      ],
    });
    const entry = await manager.shelveFiles(["a.ts", "b.ts"], "Two");
    await manager.unshelve(entry.id, false, ["b.ts"]);
    expect(manager.getEntries()).toHaveLength(1);
    expect(Object.keys(manager.getEntry(entry.id)!.patches)).toEqual(["a.ts", "b.ts"]);
  });

  it("deleteShelf 先进 Recently Deleted，Restore/Undo 恢复，再删一次才彻底删除", async () => {
    gitService.getStatus.mockResolvedValue({
      staged: [],
      unstaged: [{ path: "d.ts", status: "modified", staged: false } as FileChange],
    });
    const entry = await manager.shelveFiles(["d.ts"], "Delete");
    const originalDate = manager.getEntry(entry.id)!.createdAt;
    expect(manager.deleteShelf(entry.id)).toBe(originalDate);
    expect(manager.getEntry(entry.id)).toMatchObject({ deleted: true });
    manager.restoreEntry(entry.id, originalDate);
    expect(manager.getEntry(entry.id)).toMatchObject({ deleted: false, createdAt: originalDate });
    manager.deleteShelf(entry.id);
    expect(manager.deleteShelf(entry.id)).toBeUndefined();
    expect(manager.getEntries()).toHaveLength(0);
  });

  it("Import Patches：每个补丁文件一个条目，名字取文件名（_ 换空格），非补丁文件报失败", async () => {
    const patchFile = path.join(workspaceRoot, "my_fix.patch");
    fs.writeFileSync(patchFile, [
      "Index: src/a.ts",
      "===================================================================",
      "diff --git a/src/a.ts b/src/a.ts",
      "--- a/src/a.ts\t(revision 1)",
      "+++ b/src/a.ts\t(date 1)",
      "@@ -1 +1 @@",
      "-old",
      "+new",
      "diff --git a/n.txt b/n.txt",
      "new file mode 100644",
      "--- /dev/null",
      "+++ b/n.txt",
      "@@ -0,0 +1 @@",
      "+hello",
      "",
    ].join("\n"));
    const notPatch = path.join(workspaceRoot, "readme.txt");
    fs.writeFileSync(notPatch, "hello");
    const { imported, failed } = manager.importPatches([patchFile, notPatch]);
    expect(failed).toEqual([notPatch]);
    expect(imported).toHaveLength(1);
    expect(imported[0].name).toBe("my fix");
    expect(imported[0].files).toEqual([
      { path: "src/a.ts", oldPath: undefined, status: "modified", staged: false },
      { path: "n.txt", oldPath: undefined, status: "added", staged: false },
    ]);
    expect(manager.getEntries()).toHaveLength(1);
    // The local file is the base of an imported patch without blob ids.
    fs.mkdirSync(path.join(workspaceRoot, "src"));
    fs.writeFileSync(path.join(workspaceRoot, "src/a.ts"), "old\n");
    await expect(manager.getFileVersions(imported[0].id, "src/a.ts")).resolves.toEqual({ before: "old\n", after: "new\n" });
    await expect(manager.getFileVersions(imported[0].id, "n.txt")).resolves.toEqual({ before: "", after: "hello\n" });
  });

  it("unshelve untracked 文件恢复文件内容", async () => {
    const filePath = "restore-me.txt";
    const absPath = path.join(workspaceRoot, filePath);
    fs.writeFileSync(absPath, "original content", "utf-8");

    gitService.getStatus.mockResolvedValue({
      staged: [],
      unstaged: [{ path: filePath, status: "untracked", staged: false } as FileChange],
    });
    const entry = await manager.shelveFiles([filePath], "Restore");
    // 文件已被删除
    expect(fs.existsSync(absPath)).toBe(false);
    await manager.unshelve(entry.id, false);
    // 文件恢复
    expect(fs.existsSync(absPath)).toBe(true);
    expect(fs.readFileSync(absPath, "utf-8")).toBe("original content");
  });

  it("unshelve 预检查失败时不会覆盖已存在的 untracked 文件", async () => {
    const filePath = "conflict.txt";
    const absPath = path.join(workspaceRoot, filePath);
    fs.writeFileSync(absPath, "original content", "utf-8");

    gitService.getStatus.mockResolvedValue({
      staged: [],
      unstaged: [{ path: filePath, status: "untracked", staged: false } as FileChange],
    });
    const entry = await manager.shelveFiles([filePath], "Conflict");

    fs.writeFileSync(absPath, "existing content", "utf-8");

    await expect(manager.unshelve(entry.id, false)).rejects.toThrow(
      "Failed to apply shelved changes",
    );
    expect(fs.readFileSync(absPath, "utf-8")).toBe("existing content");
  });

  it("unshelve patch 应用失败时会回滚之前已应用的文件", async () => {
    gitService.getStatus.mockResolvedValue({
      staged: [],
      unstaged: [
        { path: "a.ts", status: "modified", staged: false } as FileChange,
        { path: "b.ts", status: "modified", staged: false } as FileChange,
      ],
    });
    const entry = await manager.shelveFiles(["a.ts", "b.ts"], "Rollback Apply");

    let applyCalls = 0;
    gitService.git.mockImplementation(async (args: string[]) => {
      if (args[0] === "apply" && args[1] === "--check") {
        return "";
      }
      if (args[0] === "apply" && args[1] === "-R") {
        return "";
      }
      if (args[0] === "apply") {
        applyCalls += 1;
        if (applyCalls === 2) {
          throw new Error("apply failed");
        }
      }
      return "";
    });

    await expect(manager.unshelve(entry.id, false)).rejects.toThrow(
      "Failed to apply shelved changes for: b.ts",
    );
    expect(gitService.git).toHaveBeenCalledWith(
      expect.arrayContaining(["apply", "-R", expect.stringContaining(".patch")]),
    );
    expect(manager.getEntries()).toHaveLength(1);
  });

  it("unshelve untracked 恢复失败时会删除之前已恢复的文件", async () => {
    const firstPath = "restore-first.txt";
    const secondPath = "restore-second.txt";
    fs.writeFileSync(path.join(workspaceRoot, firstPath), "first", "utf-8");
    fs.writeFileSync(path.join(workspaceRoot, secondPath), "second", "utf-8");

    gitService.getStatus.mockResolvedValue({
      staged: [],
      unstaged: [
        { path: firstPath, status: "untracked", staged: false } as FileChange,
        { path: secondPath, status: "untracked", staged: false } as FileChange,
      ],
    });
    const entry = await manager.shelveFiles([firstPath, secondPath], "Untracked rollback");

    fs.mkdirSync(path.join(workspaceRoot, secondPath), { recursive: true });

    await expect(manager.unshelve(entry.id, false)).rejects.toThrow(
      "Failed to apply shelved changes for: restore-second.txt",
    );
    expect(fs.existsSync(path.join(workspaceRoot, firstPath))).toBe(false);
    expect(manager.getEntries()).toHaveLength(1);
  });

  it("unshelve 不存在的 id 抛出错误", async () => {
    await expect(manager.unshelve("ghost-id")).rejects.toThrow("not found");
  });

  // ── getEntry ─────────────────────────────────────────────
  it("getEntry 返回正确条目", async () => {
    gitService.getStatus.mockResolvedValue({
      staged: [],
      unstaged: [{ path: "x.ts", status: "modified", staged: false } as FileChange],
    });
    const entry = await manager.shelveFiles(["x.ts"], "Find Me");
    const found = manager.getEntry(entry.id);
    expect(found?.name).toBe("Find Me");
  });

  it("getEntry 不存在的 id 返回 null", () => {
    expect(manager.getEntry("nobody")).toBeNull();
  });

  // ── 路径穿越防护 ─────────────────────────────────────────
  it("getEntry 拒绝路径穿越 id (../evil)", () => {
    expect(manager.getEntry("../evil")).toBeNull();
  });

  it("getEntry 拒绝包含斜杠的 id", () => {
    expect(manager.getEntry("a/b")).toBeNull();
    expect(manager.getEntry("a\\b")).toBeNull();
  });

  // ── deleteEntry ──────────────────────────────────────────
  it("deleteEntry 删除指定条目", async () => {
    gitService.getStatus.mockResolvedValue({
      staged: [],
      unstaged: [{ path: "d.ts", status: "modified", staged: false } as FileChange],
    });
    const entry = await manager.shelveFiles(["d.ts"], "Delete");
    manager.deleteEntry(entry.id);
    expect(manager.getEntries()).toHaveLength(0);
  });

  // ── renameEntry ──────────────────────────────────────────
  it("renameEntry 修改条目名称并持久化", async () => {
    gitService.getStatus.mockResolvedValue({
      staged: [],
      unstaged: [{ path: "r.ts", status: "modified", staged: false } as FileChange],
    });
    const entry = await manager.shelveFiles(["r.ts"], "Old Name");
    manager.renameEntry(entry.id, "New Name");
    expect(manager.getEntry(entry.id)?.name).toBe("New Name");
  });

  // ── 迁移旧路径 ───────────────────────────────────────────
  it("构造时迁移 .intellij-git/shelf 旧路径", () => {
    // 使用全新工作目录（未曾初始化过 ShelfManager）
    const freshRoot = makeTempGitRepo();
    try {
      const oldShelfDir = path.join(freshRoot, ".intellij-git", "shelf");
      fs.mkdirSync(oldShelfDir, { recursive: true });
      const fakeEntry = {
        id: "shelf_old",
        name: "Old Shelf",
        createdAt: Date.now(),
        files: [],
        patches: {},
      };
      fs.writeFileSync(path.join(oldShelfDir, "shelf_old.json"), JSON.stringify(fakeEntry), "utf-8");

      const freshGitService = makeMockGitService(freshRoot);
      const mgr = new ShelfManager(freshGitService, freshRoot);
      const entries = mgr.getEntries();
      expect(entries.some((e) => e.name === "Old Shelf")).toBe(true);
      // 旧目录应被清除
      expect(fs.existsSync(oldShelfDir)).toBe(false);
    } finally {
      cleanup(freshRoot);
    }
  });

  it("迁移失败时保留并继续使用旧 shelf 数据", () => {
    const freshRoot = makeTempGitRepo();
    try {
      const oldShelfDir = path.join(freshRoot, ".intellij-git", "shelf");
      fs.mkdirSync(oldShelfDir, { recursive: true });
      fs.writeFileSync(
        path.join(oldShelfDir, "legacy.json"),
        JSON.stringify({
          id: "legacy",
          name: "Legacy Safe Shelf",
          createdAt: Date.now(),
          files: [],
          patches: {},
        }),
        "utf-8",
      );
      const destinationDir = path.join(freshRoot, ".git", "intellij-git");
      fs.mkdirSync(destinationDir, { recursive: true });
      fs.chmodSync(destinationDir, 0o555);

      const mgr = new ShelfManager(makeMockGitService(freshRoot), freshRoot);

      fs.chmodSync(destinationDir, 0o755);
      expect(mgr.getEntries()[0].name).toBe("Legacy Safe Shelf");
      expect(fs.existsSync(oldShelfDir)).toBe(true);
    } finally {
      const destinationDir = path.join(freshRoot, ".git", "intellij-git");
      if (fs.existsSync(destinationDir)) fs.chmodSync(destinationDir, 0o755);
      cleanup(freshRoot);
    }
  });

  it("支持 .git 文件形式的 linked worktree shelf 目录", async () => {
    const freshRoot = makeTempGitRepo();
    try {
      fs.rmSync(path.join(freshRoot, ".git"), { recursive: true, force: true });
      const actualGitDir = path.join(freshRoot, "actual-git-dir");
      fs.mkdirSync(actualGitDir, { recursive: true });
      fs.writeFileSync(
        path.join(freshRoot, ".git"),
        `gitdir: ${actualGitDir}\n`,
        "utf-8",
      );
      const linkedService = makeMockGitService(freshRoot);
      linkedService.getStatus.mockResolvedValue({
        staged: [],
        unstaged: [
          { path: "linked.ts", status: "modified", staged: false } as FileChange,
        ],
      });

      const mgr = new ShelfManager(linkedService, freshRoot);
      await mgr.shelveFiles(["linked.ts"], "Linked Shelf");

      expect(
        fs.existsSync(path.join(actualGitDir, "intellij-git", "shelf")),
      ).toBe(true);
      expect(mgr.getEntries()[0].name).toBe("Linked Shelf");
    } finally {
      cleanup(freshRoot);
    }
  });

  // ── getEntries 按时间倒序 ────────────────────────────────
  it("getEntries 按 createdAt 倒序返回", async () => {
    gitService.getStatus.mockResolvedValue({
      staged: [],
      unstaged: [
        { path: "a.ts", status: "modified", staged: false } as FileChange,
        { path: "b.ts", status: "modified", staged: false } as FileChange,
      ],
    });
    await manager.shelveFiles(["a.ts"], "First");
    await new Promise((r) => setTimeout(r, 10)); // 确保时间戳不同
    await manager.shelveFiles(["b.ts"], "Second");
    const entries = manager.getEntries();
    expect(entries[0].name).toBe("Second");
    expect(entries[1].name).toBe("First");
  });
});
