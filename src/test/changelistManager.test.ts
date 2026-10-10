import { describe, it, expect, beforeEach, afterEach } from "vitest";
import * as fs from "fs";
import * as os from "os";
import * as path from "path";
import { ChangelistManager } from "../git/ChangelistManager";

function makeTempGitRepo(): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "intellij-git-test-"));
  fs.mkdirSync(path.join(dir, ".git"), { recursive: true });
  return dir;
}

function cleanup(dir: string): void {
  fs.rmSync(dir, { recursive: true, force: true });
}

describe("ChangelistManager", () => {
  let workspaceRoot: string;
  let manager: ChangelistManager;

  beforeEach(() => {
    workspaceRoot = makeTempGitRepo();
    manager = new ChangelistManager(workspaceRoot);
  });

  afterEach(() => {
    cleanup(workspaceRoot);
  });

  // ── 初始化 ──────────────────────────────────────────────
  it("初始化时存在一个默认 changelist 'Changes'", () => {
    const lists = manager.getAll();
    expect(lists).toHaveLength(1);
    expect(lists[0].name).toBe("Changes");
    expect(lists[0].isDefault).toBe(true);
    expect(lists[0].id).toBe("default");
  });

  it("持久化到 .git/intellij-git/changelists.json", () => {
    const storePath = path.join(workspaceRoot, ".git", "intellij-git", "changelists.json");
    expect(fs.existsSync(storePath)).toBe(true);
  });

  // ── create ───────────────────────────────────────────────
  it("create 添加新 changelist", () => {
    manager.create("Feature A");
    const lists = manager.getAll();
    expect(lists).toHaveLength(2);
    expect(lists[1].name).toBe("Feature A");
    expect(lists[1].isDefault).toBe(false);
  });

  it("create 持久化，重新加载后仍存在", () => {
    manager.create("Persistent");
    const mgr2 = new ChangelistManager(workspaceRoot);
    const names = mgr2.getAll().map((c) => c.name);
    expect(names).toContain("Persistent");
  });

  it("损坏的数据结构不会覆盖原始恢复副本", () => {
    const storeDir = path.join(workspaceRoot, ".git", "intellij-git");
    const malformed = JSON.stringify([{ id: "old", name: "Old", files: null }]);
    fs.writeFileSync(path.join(storeDir, "changelists.json"), malformed);
    const restored = new ChangelistManager(workspaceRoot);
    expect(restored.getAll()[0].isDefault).toBe(true);
    const backup = fs.readdirSync(storeDir).find((file) => file.includes(".corrupt-"))!;
    expect(fs.readFileSync(path.join(storeDir, backup), "utf8")).toBe(malformed);
  });

  it("加载时修复默认列表与重复文件的不变量", () => {
    const store = path.join(workspaceRoot, ".git", "intellij-git", "changelists.json");
    fs.writeFileSync(store, JSON.stringify([
      { id: "a", name: "A", files: ["x", "x"], isDefault: false },
      { id: "b", name: "B", files: ["x", "y"], isDefault: false },
    ]));
    const restored = new ChangelistManager(workspaceRoot);
    restored.assignUntracked(["z"]);
    expect(restored.getAll()).toEqual([
      { id: "a", name: "A", files: ["x", "z"], isDefault: true },
      { id: "b", name: "B", files: ["y"], isDefault: false },
    ]);
  });

  it("持久化失败时文件和内存都保留最后成功的状态", () => {
    const storeDir = path.join(workspaceRoot, ".git", "intellij-git");
    const original = manager.getAll();
    fs.chmodSync(storeDir, 0o555);
    try {
      expect(() => manager.create("cannot save")).toThrow();
      expect(manager.getAll()).toEqual(original);
      expect(new ChangelistManager(workspaceRoot).getAll()).toEqual(original);
    } finally {
      fs.chmodSync(storeDir, 0o755);
    }
  });

  // ── rename ───────────────────────────────────────────────
  it("rename 修改 changelist 名称", () => {
    const cl = manager.create("Old Name");
    const ok = manager.rename(cl.id, "New Name");
    expect(ok).toBe(true);
    expect(manager.getAll().find((c) => c.id === cl.id)?.name).toBe("New Name");
  });

  it("rename 不存在的 id 返回 false", () => {
    expect(manager.rename("nonexistent", "X")).toBe(false);
  });

  // ── remove ───────────────────────────────────────────────
  it("remove 删除非默认 changelist，文件移到默认", () => {
    const cl = manager.create("To Delete");
    manager.moveFile("file.ts", cl.id);
    manager.remove(cl.id);
    const lists = manager.getAll();
    expect(lists).toHaveLength(1);
    expect(lists[0].files).toContain("file.ts");
  });

  it("remove 不能删除默认 changelist", () => {
    const defaultCl = manager.getAll().find((c) => c.isDefault)!;
    const result = manager.remove(defaultCl.id);
    expect(result).toBe(false);
    expect(manager.getAll()).toHaveLength(1);
  });

  it("remove 不存在的 id 返回 false", () => {
    expect(manager.remove("ghost")).toBe(false);
  });

  // ── moveFile ─────────────────────────────────────────────
  it("moveFile 将文件从一个 changelist 移到另一个", () => {
    const cl = manager.create("Target");
    manager.moveFile("src/foo.ts", cl.id);
    const lists = manager.getAll();
    expect(lists[0].files).not.toContain("src/foo.ts"); // default
    expect(lists[1].files).toContain("src/foo.ts");     // target
  });

  it("moveFile 同一文件不会重复添加", () => {
    const cl = manager.create("Target");
    manager.moveFile("dup.ts", cl.id);
    manager.moveFile("dup.ts", cl.id);
    const count = manager.getAll().find((c) => c.id === cl.id)!.files.filter((f) => f === "dup.ts").length;
    expect(count).toBe(1);
  });

  it("moveFile 到不存在的 changelist 返回 false", () => {
    expect(manager.moveFile("a.ts", "ghost")).toBe(false);
  });

  // ── setDefault ───────────────────────────────────────────
  it("setDefault 切换默认 changelist", () => {
    const cl = manager.create("New Default");
    manager.setDefault(cl.id);
    const lists = manager.getAll();
    expect(lists.find((c) => c.isDefault)?.id).toBe(cl.id);
    expect(lists.find((c) => c.id === "default")?.isDefault).toBe(false);
  });

  it("setDefault 不存在的 id 返回 false", () => {
    expect(manager.setDefault("ghost")).toBe(false);
  });

  it("assignUntracked deduplicates partially staged paths within a snapshot", () => {
    manager.assignUntracked(["partial.ts", "partial.ts", "other.ts"]);
    expect(manager.getAll()[0].files).toEqual(["partial.ts", "other.ts"]);
  });

  // ── assignUntracked ──────────────────────────────────────
  it("assignUntracked 将未分配文件加到默认 changelist", () => {
    manager.assignUntracked(["a.ts", "b.ts"]);
    expect(manager.getAll()[0].files).toContain("a.ts");
    expect(manager.getAll()[0].files).toContain("b.ts");
  });

  it("assignUntracked 已分配文件不重复添加", () => {
    const cl = manager.create("Other");
    manager.moveFile("taken.ts", cl.id);
    manager.assignUntracked(["taken.ts", "new.ts"]);
    const defaultFiles = manager.getAll().find((c) => c.id === "default")!.files;
    expect(defaultFiles).not.toContain("taken.ts");
    expect(defaultFiles).toContain("new.ts");
  });

  // ── pruneFiles ───────────────────────────────────────────
  it("pruneFiles 移除不在当前列表中的文件", () => {
    manager.assignUntracked(["keep.ts", "remove.ts"]);
    manager.pruneFiles(["keep.ts"]);
    const files = manager.getAll()[0].files;
    expect(files).toContain("keep.ts");
    expect(files).not.toContain("remove.ts");
  });

  it("pruneFiles 空列表清空所有文件", () => {
    manager.assignUntracked(["a.ts", "b.ts"]);
    manager.pruneFiles([]);
    expect(manager.getAll()[0].files).toHaveLength(0);
  });

  // ── 迁移旧路径 ────────────────────────────────────────────
  it("构造时迁移 .intellij-git/ 旧路径数据", () => {
    // 使用全新工作目录（未曾初始化过 ChangelistManager）
    const freshRoot = makeTempGitRepo();
    try {
      const oldDir = path.join(freshRoot, ".intellij-git");
      fs.mkdirSync(oldDir, { recursive: true });
      fs.writeFileSync(
        path.join(oldDir, "changelists.json"),
        JSON.stringify([{ id: "migrated-cl", name: "Migrated", files: ["x.ts"], isDefault: true }]),
        "utf-8",
      );
      const mgr = new ChangelistManager(freshRoot);
      const lists = mgr.getAll();
      expect(lists[0].name).toBe("Migrated");
      // 旧目录应被清除
      expect(fs.existsSync(oldDir)).toBe(false);
    } finally {
      cleanup(freshRoot);
    }
  });

  it("迁移失败时保留并继续使用旧 changelist 数据", () => {
    const freshRoot = makeTempGitRepo();
    try {
      const oldDir = path.join(freshRoot, ".intellij-git");
      const oldPath = path.join(oldDir, "changelists.json");
      fs.mkdirSync(oldDir, { recursive: true });
      fs.writeFileSync(
        oldPath,
        JSON.stringify([
          {
            id: "legacy-cl",
            name: "Legacy Safe",
            files: ["safe.ts"],
            isDefault: true,
          },
        ]),
        "utf-8",
      );
      const destinationDir = path.join(freshRoot, ".git", "intellij-git");
      fs.mkdirSync(destinationDir, { recursive: true });
      fs.chmodSync(destinationDir, 0o555);

      const mgr = new ChangelistManager(freshRoot);

      fs.chmodSync(destinationDir, 0o755);
      expect(mgr.getAll()[0].name).toBe("Legacy Safe");
      expect(fs.existsSync(oldPath)).toBe(true);
    } finally {
      const destinationDir = path.join(freshRoot, ".git", "intellij-git");
      if (fs.existsSync(destinationDir)) fs.chmodSync(destinationDir, 0o755);
      cleanup(freshRoot);
    }
  });

  it("支持 .git 文件形式的 linked worktree 元数据目录", () => {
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

      const mgr = new ChangelistManager(freshRoot);
      mgr.create("Worktree List");

      expect(
        fs.existsSync(
          path.join(actualGitDir, "intellij-git", "changelists.json"),
        ),
      ).toBe(true);
    } finally {
      cleanup(freshRoot);
    }
  });

  it("损坏的 JSON 文件重置为默认 changelist", () => {
    const storePath = path.join(workspaceRoot, ".git", "intellij-git", "changelists.json");
    fs.writeFileSync(storePath, "not json", "utf-8");
    const mgr = new ChangelistManager(workspaceRoot);
    const lists = mgr.getAll();
    expect(lists[0].name).toBe("Changes");
  });
});
