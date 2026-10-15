import { describe, expect, it, vi } from "vitest";
import { GitService } from "../git/GitService";

// Commit panel helpers of GitService; Git itself is mocked.
describe("commit panel GitService helpers", () => {
  it("labels unmerged entries with IntelliJ's conflict type", async () => {
    const service = new GitService("/unused");
    vi.spyOn(service, "isConflictSidesReversed").mockReturnValue(false);
    const unmerged = (xy: string, file: string) =>
      `u ${xy} N... 100644 100644 100644 100644 aaa bbb ccc ${file}`;
    vi.spyOn(service, "git").mockImplementation(async (args: string[]) => {
      if (args[0] === "config") return "normal";
      return [
        unmerged("UU", "both.ts"),
        unmerged("DU", "ours-deleted.ts"),
        unmerged("UD", "theirs-deleted.ts"),
        unmerged("AA", "both-added.ts"),
        unmerged("UA", "theirs-added.ts"),
        "",
      ].join("\0");
    });
    const { unstaged } = await service.getStatus();
    expect(unstaged.map((file) => [file.path, file.status, file.conflictType])).toEqual([
      ["both.ts", "conflicted", "both modified"],
      ["ours-deleted.ts", "conflicted", "deleted by you"],
      ["theirs-deleted.ts", "conflicted", "deleted by them"],
      ["both-added.ts", "conflicted", "both added"],
      ["theirs-added.ts", "conflicted", "added by them"],
    ]);
  });

  it("swaps you and them while rebasing", async () => {
    const service = new GitService("/unused");
    vi.spyOn(service, "isConflictSidesReversed").mockReturnValue(true);
    vi.spyOn(service, "git").mockImplementation(async (args: string[]) =>
      args[0] === "config" ? "normal" : "u DU N... 100644 100644 100644 100644 a b c file.ts\0");
    const { unstaged } = await service.getStatus();
    expect(unstaged[0].conflictType).toBe("deleted by them");
  });

  it("formats the configured user as name <email>", async () => {
    const service = new GitService("/unused");
    vi.spyOn(service, "gitAllowNonZero").mockImplementation(async (args: string[]) =>
      args[2] === "user.name" ? "Demo User\n" : "demo@example.com\n");
    expect(await service.getCurrentUserIdent()).toBe("Demo User <demo@example.com>");
  });

  it("finds config-based commit hooks", async () => {
    const service = new GitService("/unused");
    vi.spyOn(service, "gitAllowNonZero").mockImplementation(async (args: string[]) =>
      args[0] === "rev-parse" ? "" : "hook.lint.event pre-commit\n");
    expect(await service.hasCommitHooks()).toBe(true);
  });
});
