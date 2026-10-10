import { describe, expect, it, vi } from "vitest";
import { GitService } from "../git/GitService";

describe("ignored files parsing", () => {
  it("preserves whitespace, newlines and Unicode in NUL-separated paths", async () => {
    const service = new GitService("/unused");
    const paths = [" leading.txt", "trailing.txt ", "line\nbreak.txt", "目录/文件.txt", "   "];
    const git = vi.spyOn(service, "git").mockResolvedValue(paths.join("\0") + "\0");
    expect(await service.getIgnoredFiles()).toEqual(paths);
    expect(git).toHaveBeenCalledWith(["ls-files", "--others", "--ignored", "--exclude-standard", "--directory", "-z"]);
  });

  it("does not turn command failures into a successful empty result", async () => {
    const service = new GitService("/unused");
    vi.spyOn(service, "git").mockRejectedValue(new Error("permission denied"));
    await expect(service.getIgnoredFiles()).rejects.toThrow("permission denied");
  });
});
