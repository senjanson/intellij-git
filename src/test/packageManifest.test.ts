import { describe, expect, it } from "vitest";
import * as fs from "fs";
import * as path from "path";

type PackageManifest = {
  contributes?: {
    commands?: Array<{ command: string }>;
    keybindings?: Array<{
      command: string;
      key: string;
      mac?: string;
      when?: string;
    }>;
  };
};

const projectRoot = path.resolve(__dirname, "../..");
const manifest = JSON.parse(
  fs.readFileSync(path.join(projectRoot, "package.json"), "utf-8"),
) as PackageManifest;
const extensionSource = fs.readFileSync(
  path.join(projectRoot, "src/extension.ts"),
  "utf-8",
);

describe("package manifest", () => {
  it("contributes.commands 与 extension.ts 的 registerCommand 完全一致", () => {
    const declared = (manifest.contributes?.commands ?? [])
      .map(({ command }) => command)
      .sort();
    const registered = Array.from(
      extensionSource.matchAll(
        /(?:registerCommand|registerGitCommand)\(\s*"([^"]+)"/g,
      ),
      (match) => match[1],
    ).sort();

    expect(registered).toEqual(declared);
  });

  it.each([
    ["intellijGit.commit", "ctrl+k", "cmd+k"],
    ["intellijGit.push", "ctrl+shift+k", "cmd+shift+k"],
    ["intellijGit.fetch", "ctrl+t", "cmd+t"],
    ["intellijGit.pull", "ctrl+shift+a", "cmd+shift+a"],
  ])("%s 在工作区内按 IntelliJ 快捷键全局生效", (command, key, mac) => {
    const binding = manifest.contributes?.keybindings?.find(
      (candidate) => candidate.command === command,
    );

    expect(binding).toMatchObject({
      command,
      key,
      mac,
      when: "workspaceFolderCount > 0 && !inputFocus",
    });
  });
});

describe("editor and workbench integration (IntelliJ Git.ContextMenu, keymap, titles)", () => {
  const contributes = (manifest as any).contributes;
  const menus = contributes.menus as Record<string, Array<{ command?: string; submenu?: string; group?: string; when?: string }>>;
  const binding = (command: string) => contributes.keybindings.filter((entry: any) => entry.command === command);
  const title = (command: string) => contributes.commands.find((entry: any) => entry.command === command)?.title;

  it("editor and Project View context menus have a single \"Git\" submenu instead of flat items", () => {
    expect(contributes.submenus).toContainEqual({ id: "intellijGit.gitMenu", label: "Git" });
    for (const place of ["editor/context", "explorer/context"]) {
      expect(menus[place]).toEqual([
        expect.objectContaining({ submenu: "intellijGit.gitMenu", when: "resourceScheme == file && workspaceFolderCount > 0" }),
      ]);
    }
    expect((menus["editor/title"] ?? []).some((entry) => entry.command === "intellijGit.toggleBlame")).toBe(false);
  });

  it("orders the Git submenu like Git.FileActions followed by GitRepositoryActions", () => {
    const order = menus["intellijGit.gitMenu"]
      .slice()
      .sort((a, b) => {
        const [groupA, orderA] = a.group!.split("@");
        const [groupB, orderB] = b.group!.split("@");
        return groupA === groupB ? Number(orderA) - Number(orderB) : groupA.localeCompare(groupB);
      })
      .map((entry) => entry.command);
    const expected = [
      "intellijGit.compareWithSameVersion",
      "intellijGit.compareWithRevision",
      "intellijGit.compareWithBranch",
      "intellijGit.showFileHistory",
      "intellijGit.showBlockHistory",
      "intellijGit.push",
      "intellijGit.pull",
      "intellijGit.fetch",
      "intellijGit.mergeBranch",
      "intellijGit.stashChanges",
      "intellijGit.unstashChanges",
      "intellijGit.configureRemotes",
      "intellijGit.cloneRepository",
    ];
    const positions = expected.map((command) => order.indexOf(command));
    expect(positions.every((position) => position >= 0)).toBe(true);
    expect(positions).toEqual([...positions].sort((a, b) => a - b));
  });

  it("puts Annotate with Git Blame first in the line number menu and annotation actions behind it", () => {
    const lineNumber = menus["editor/lineNumber/context"];
    expect(lineNumber[0]).toMatchObject({ command: "intellijGit.toggleBlame", group: "0_intellijGit_1annotate@1" });
    for (const command of ["intellijGit.showDiffFromAnnotation", "intellijGit.copyRevisionNumber", "intellijGit.annotatePreviousRevision", "intellijGit.showInFileHistory"]) {
      expect(lineNumber.find((entry) => entry.command === command)?.when).toContain("editorLineNumber not in intellijGit.blameUnannotatedLines");
    }
    expect(lineNumber.at(-1)).toMatchObject({ command: "intellijGit.closeAnnotations", when: "intellijGit.blameActive" });
  });

  it("uses IntelliJ action texts for command titles", () => {
    expect(title("intellijGit.toggleBlame")).toBe("Annotate with Git Blame");
    expect(title("intellijGit.showFileHistory")).toBe("Show History");
    expect(title("intellijGit.showBlockHistory")).toBe("Show History for Selection…");
    expect(title("intellijGit.completeMerge")).toBe("Commit merge");
    expect(title("intellijGit.rebaseContinue")).toBe("Continue Rebase");
    expect(title("intellijGit.cherryPickAbort")).toBe("Abort Cherry-Pick");
    expect(title("intellijGit.compareWithBranch")).toBe("Compare with Branch or Tag…");
    expect(title("intellijGit.updateProject")).toBe("Update Project…");
    expect((manifest as any).contributes.configuration.properties["intellijGit.blameEnabled"]).toBeUndefined();
  });

  it("shows state commands only in their repository state and hides argument-only commands", () => {
    const palette = new Map(menus.commandPalette.map((entry) => [entry.command, entry.when]));
    expect(palette.get("intellijGit.openCommitInLog")).toBe("false");
    expect(palette.get("intellijGit.completeMerge")).toBe("intellijGit.repoState == 'merge' && !intellijGit.hasConflicts");
    expect(palette.get("intellijGit.rebaseSkip")).toBe("intellijGit.repoState == 'rebase'");
    expect(palette.get("intellijGit.cherryPickContinue")).toBe("intellijGit.repoState == 'cherry-pick'");
    expect(palette.get("intellijGit.fetch")).toBe("workspaceFolderCount > 0");
    expect(palette.has("intellijGit.cloneRepository")).toBe(false);
  });

  it("follows the IntelliJ macOS keymap without shadowing VS Code shortcuts", () => {
    // No IntelliJ default, and they collide with VS Code / macOS typing.
    for (const command of ["intellijGit.showFileHistory", "intellijGit.shelveChanges", "intellijGit.stashChanges", "intellijGit.showBlockHistory"]) {
      expect(binding(command)).toEqual([]);
    }
    expect(binding("intellijGit.refreshLog")).toEqual([{ command: "intellijGit.refreshLog", key: "ctrl+f5", mac: "cmd+r", when: "intellijGitFocus" }]);
    expect(binding("intellijGit.commitAndPush")[0]).toMatchObject({ key: "ctrl+alt+k", mac: "cmd+alt+k" });
    expect(binding("intellijGit.vcsOperationsPopup")[0]).toMatchObject({ key: "alt+`", mac: "ctrl+v" });
  });
});
