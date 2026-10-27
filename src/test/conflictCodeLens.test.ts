import { describe, expect, it, vi } from "vitest";

vi.mock("vscode", () => ({
  EventEmitter: class { event = vi.fn(); fire = vi.fn(); dispose() {} },
  Range: class { constructor(readonly startLine: number) {} },
  CodeLens: class { constructor(readonly range: unknown, readonly command: { title: string; command: string; arguments?: unknown[] }) {} },
}));

import { ConflictCodeLensProvider } from "../providers/ConflictCodeLensProvider";

const doc = (fsPath: string) => ({ uri: { scheme: "file", fsPath } }) as any;

describe("conflicted file banner (MergeConflictResolveUtil.NotificationProvider)", () => {
  const service = { workspaceRoot: "/repo", getConflictFiles: vi.fn().mockResolvedValue([{ path: "src/app.ts" }]) };
  const manager = { getGitService: () => service } as any;

  it("a conflicted file gets the banner on the first line; other files nothing", async () => {
    const provider = new ConflictCodeLensProvider(manager, () => undefined);
    const lenses = (await provider.provideCodeLenses(doc("/repo/src/app.ts"))) as any[];
    expect(lenses.map((lens) => lens.command.title)).toEqual(["File has unresolved merge conflicts", "Resolve conflicts…"]);
    expect(lenses[1].command.command).toBe("intellijGit.resolveFileConflicts");
    expect(lenses[0].range.startLine).toBe(0);
    expect(await provider.provideCodeLenses(doc("/repo/other.ts"))).toEqual([]);
    expect(await provider.provideCodeLenses(doc("/elsewhere/app.ts"))).toEqual([]);
    // One status read until the repository changes.
    expect(service.getConflictFiles).toHaveBeenCalledTimes(1);
    provider.refresh();
    await provider.provideCodeLenses(doc("/repo/src/app.ts"));
    expect(service.getConflictFiles).toHaveBeenCalledTimes(2);
  });

  it("while its merge window is open the banner says so", async () => {
    const provider = new ConflictCodeLensProvider(manager, () => ({ workspaceRoot: "/repo", path: "src/app.ts" }));
    const lenses = (await provider.provideCodeLenses(doc("/repo/src/app.ts"))) as any[];
    expect(lenses.map((lens) => lens.command.title)).toEqual(["Resolving merge conflicts is in progress"]);
  });
});
