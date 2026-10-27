import { describe, expect, it } from "vitest";
import * as fs from "fs";
import * as path from "path";
import { GitService, parseGpgSecretKeys } from "../git/GitService";
import * as os from "os";
import { execFileSync } from "child_process";

const extensionSource = fs.readFileSync(path.join(__dirname, "../extension.ts"), "utf8");

/** The body of a registered command in extension.ts, up to the next registration. */
function commandBody(command: string): string {
  const start = extensionSource.indexOf(`registerGitCommand("${command}"`);
  expect(start).toBeGreaterThan(-1);
  const next = extensionSource.indexOf("registerGitCommand(", start + 1);
  return extensionSource.slice(start, next < 0 ? undefined : next);
}

describe("C15 回归修复", () => {
  it("Unshallow 不弹确认框，成功文案用 unshallow.repository.notification.success.title（GitUnshallowRepositoryAction）", () => {
    const body = commandBody("intellijGit.unshallow");
    expect(body).not.toContain("modal: true");
    expect(body).toContain("Unshallowing repository…");
    expect(body).toContain("The repository was converted to a complete one");
  });

  it("Unstash Changes… 打开 Stash 标签并选中该仓库的第一个 stash（GitUnstash → GitStashUIHandler.showStashes(root)）", () => {
    const body = commandBody("intellijGit.unstashChanges");
    expect(body).not.toContain("showQuickPick");
    expect(body).toContain('showSavedWorkTab("stash", service.workspaceRoot)');
  });

  it("GPG 密钥列表按 parseSecretKeys：只要能签名、未禁用的 sec，描述取后面的 uid", () => {
    const output = [
      "sec:u:255:22:AAAA1111BBBB2222:1700000000:::u:::scESC:::+:::23::0:",
      "fpr:::::::::AAAA1111BBBB2222CCCC:",
      "uid:u::::1700000000::HASH::Alice <alice@example.com>::::::::::0:",
      "sec:u:255:22:DDDD3333EEEE4444:1700000000:::u:::eE:::+:::23::0:",
      "uid:u::::1700000000::HASH::Encrypt Only <e@example.com>::::::::::0:",
      "sec:u:255:22:FFFF5555AAAA6666:1700000000:::u:::scESCD:::+:::23::0:",
    ].join("\n");
    expect(parseGpgSecretKeys(output)).toEqual([{ id: "AAAA1111BBBB2222", description: "Alice <alice@example.com>" }]);
  });

  it("合并的预填信息按 GitMergeCommitMessageReader 原样读取 MERGE_MSG，保留 # Conflicts 行", () => {
    const repo = fs.mkdtempSync(path.join(os.tmpdir(), "c15-merge-msg-"));
    try {
      const git = (...args: string[]) => execFileSync("git", args, { cwd: repo, encoding: "utf8", env: { ...process.env, GIT_CONFIG_GLOBAL: os.devNull, GIT_CONFIG_NOSYSTEM: "1", GIT_AUTHOR_NAME: "T", GIT_AUTHOR_EMAIL: "t@e.st", GIT_COMMITTER_NAME: "T", GIT_COMMITTER_EMAIL: "t@e.st" } });
      git("init", "-q", "-b", "main");
      fs.writeFileSync(path.join(repo, "c.txt"), "base\n"); git("add", "."); git("commit", "-qm", "base");
      git("checkout", "-qb", "feature"); fs.writeFileSync(path.join(repo, "c.txt"), "feature\n"); git("commit", "-qam", "f");
      git("checkout", "-q", "main"); fs.writeFileSync(path.join(repo, "c.txt"), "main\n"); git("commit", "-qam", "m");
      try { git("merge", "feature"); } catch { /* conflict */ }
      const state = new GitService(repo).getOperationState();
      expect(state.type).toBe("merge");
      expect(state.message).toBe("Merge branch 'feature'\n\n# Conflicts:\n#\tc.txt");
    } finally {
      fs.rmSync(repo, { recursive: true, force: true });
    }
  });
});
