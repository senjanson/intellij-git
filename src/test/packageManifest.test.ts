import { describe, expect, it } from "vitest";
import * as fs from "fs";
import * as path from "path";
import { ANNOTATION_MENU_ITEMS } from "../annotationMenu";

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
/** contributes.configuration is a list of categories (IntelliJ Git / Git / Confirmation pages). */
const configProperty = (key: string): any => {
  const groups = (manifest as any).contributes.configuration;
  for (const group of Array.isArray(groups) ? groups : [groups]) {
    if (group.properties?.[key]) return group.properties[key];
  }
  return undefined;
};
const extensionSource = fs.readFileSync(
  path.join(projectRoot, "src/extension.ts"),
  "utf-8",
) + fs.readFileSync(path.join(projectRoot, "src/providers/LineStatusMarkers.ts"), "utf-8")
  + fs.readFileSync(path.join(projectRoot, "src/providers/RepositoryBrowser.ts"), "utf-8");

describe("package manifest", () => {
  it("contributes.commands 与 extension.ts 的 registerCommand 完全一致", () => {
    const declared = (manifest.contributes?.commands ?? [])
      .map(({ command }) => command)
      .sort();
    const registered = Array.from(
      extensionSource.matchAll(
        /(?:registerCommand|registerGitCommand|register)\(\s*"([^"]+)"/g,
      ),
      (match) => match[1],
    ).concat(ANNOTATION_MENU_ITEMS.flatMap((item) => [item.command, `${item.command}.checked`]))
      // LineStatusMarkers.STAGE_DIFF_ACTIONS, registered in a loop.
      .concat(Array.from(extensionSource.matchAll(/\{ command: "(intellijGit\.diff\.[^"]+)"/g), (match) => match[1])).sort();

    expect(registered).toEqual(declared);
  });

  it.each([
    ["intellijGit.push", "ctrl+shift+k", "cmd+shift+k"],
    // VcsActions.xml: Vcs.UpdateProject "control T" ($default; ⌘T in the macOS keymap).
    ["intellijGit.updateProject", "ctrl+t", "cmd+t"],
  ])("%s 在工作区内按 IntelliJ 快捷键全局生效（编辑器里也生效，输入框里不生效）", (command, key, mac) => {
    const binding = manifest.contributes?.keybindings?.find(
      (candidate) => candidate.command === command,
    );

    expect(binding).toMatchObject({
      command,
      key,
      mac,
      when: "workspaceFolderCount > 0 && (!inputFocus || editorTextFocus)",
    });
  });

  it("the Commit view's container has a view that is never shown to hold its badge", () => {
    // The activity bar shows the container's badges, also those of views that are not shown.
    const views = (manifest as any).contributes.views["intellij-git"];
    expect(views.map((view: { id: string }) => view.id)).toEqual(["intellijGit.commitPanel", "intellijGit.commitBadge"]);
    expect(views[1]).toMatchObject({ when: "false" });
    expect(views[1].type).toBeUndefined();
  });
});

describe("B4 keymap (multirepo P2-4, P2-6, P2-8, P2-9)", () => {
  const keybindings = (manifest as any).contributes.keybindings as Array<{ command: string; key: string; mac?: string; when?: string }>;
  const only = (command: string) => keybindings.filter((entry) => entry.command === command);

  it("⌘K commits only from the Commit view or Git Log, so ⌘K chords and the editor's ⌘K keep working", () => {
    expect(only("intellijGit.commit")).toEqual([expect.objectContaining({
      key: "ctrl+k", mac: "cmd+k",
      when: "workspaceFolderCount > 0 && !inputFocus && (focusedView == intellijGit.commitPanel || focusedView == intellijGit.gitLog)",
    })]);
  });

  it("IntelliJ's default keymaps bind neither Fetch, Pull (⇧⌘A is Find Action) nor Annotate", () => {
    expect(only("intellijGit.fetch")).toEqual([]);
    expect(only("intellijGit.pull")).toEqual([]);
    expect(only("intellijGit.toggleBlame")).toEqual([]);
    expect(keybindings.some((entry) => entry.mac === "cmd+shift+a" || entry.key === "alt+shift+b")).toBe(false);
  });

  it("⌃⌥⇧↓ / ⌃⌥⇧↑ run VcsShowNextChangeMarker / VcsShowPrevChangeMarker (caret and popup)", () => {
    expect(only("intellijGit.nextChangeMarker")).toEqual([expect.objectContaining({ key: "ctrl+alt+shift+down", mac: "ctrl+alt+shift+down" })]);
    expect(only("intellijGit.previousChangeMarker")).toEqual([expect.objectContaining({ key: "ctrl+alt+shift+up", mac: "ctrl+alt+shift+up" })]);
    expect(keybindings.some((entry) => entry.command.startsWith("workbench.action.editor."))).toBe(false);
  });

  it("VCS Operations Popup has $default alt BACK_QUOTE on Windows as well", () => {
    expect(only("intellijGit.vcsOperationsPopup")[0]).toMatchObject({ key: "alt+`", mac: "ctrl+v" });
    expect(only("intellijGit.vcsOperationsPopup")[0].when).not.toContain("isWindows");
  });

  it("ActivateCommitToolWindow ⌘0 / Alt+0 and Git.CreateNewBranch ⌥⌘N / Ctrl+Alt+N", () => {
    expect(only("intellijGit.commitPanel.focus")[0]).toMatchObject({ key: "alt+0", mac: "cmd+0" });
    expect(only("intellijGit.createBranch")[0]).toMatchObject({ key: "ctrl+alt+n", mac: "cmd+alt+n" });
  });

  it("settings follow IntelliJ's Git and Confirmation pages with their defaults", () => {
    const groups = (manifest as any).contributes.configuration as Array<{ title: string; properties: Record<string, any> }>;
    const page = (title: string) => groups.find((group) => group.title === title)!.properties;
    const git = page("Git");
    expect(Object.keys(git)).toEqual([
      "intellijGit.pathToGit", "intellijGit.enableStagingArea", "intellijGit.warnAboutCrlf", "intellijGit.warnAboutDetachedHead",
      "intellijGit.warnAboutLargeFiles", "intellijGit.warnAboutLargeFilesLimitMb", "intellijGit.warnAboutBadFileNames",
      "intellijGit.addSuffixToCherryPicksOfPublishedCommits", "intellijGit.autoUpdateIfPushRejected",
      "intellijGit.previewPushOnCommitAndPush", "intellijGit.previewPushProtectedOnly", "intellijGit.protectedBranches",
      "intellijGit.update.method", "intellijGit.update.saveChangesPolicy", "intellijGit.fetchTagsMode",
    ]);
    expect(Object.fromEntries(Object.entries(git).map(([key, value]) => [key, value.default]))).toMatchObject({
      "intellijGit.pathToGit": "", "intellijGit.enableStagingArea": true, "intellijGit.warnAboutCrlf": true, "intellijGit.warnAboutDetachedHead": true,
      "intellijGit.warnAboutLargeFiles": true, "intellijGit.warnAboutLargeFilesLimitMb": 50, "intellijGit.warnAboutBadFileNames": true,
      "intellijGit.autoUpdateIfPushRejected": false, "intellijGit.previewPushOnCommitAndPush": true,
      "intellijGit.previewPushProtectedOnly": false, "intellijGit.protectedBranches": ["master", "main"], "intellijGit.fetchTagsMode": "auto",
    });
    expect(git["intellijGit.protectedBranches"].description).toMatch(/force push/i);
    expect(page("Confirmation")["intellijGit.showDropCommitDialog"].default).toBe(true);
    expect(page("Confirmation")["intellijGit.update.showOptions"].default).toBe(true);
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
      // Besides it: Apply Patch… for patch files, Path From Repository Root in the copy group,
      // the staged version editor's own "Git" menu (Git.Stage.Index.File.Menu) and the staging diffs'
      // Stage / Revert / Unstage / Append (SimpleDiffViewer.createEditorPopupActions, C17).
      const others = ["intellijGit.applyPatch", "intellijGit.copyPathFromRepositoryRoot"];
      expect(menus[place].filter((entry) => !others.includes(entry.command!) && entry.submenu !== "intellijGit.stagedFileMenu" && !entry.command?.startsWith("intellijGit.diff."))).toEqual([
        expect.objectContaining({ submenu: "intellijGit.gitMenu", when: "resourceScheme == file && workspaceFolderCount > 0" }),
      ]);
    }
    // ChangesView.ApplyPatch.LangGroup: "Apply Patch…" in the Project view popup, only for patch files.
    expect(menus["explorer/context"]).toContainEqual(expect.objectContaining({
      command: "intellijGit.applyPatch",
      when: expect.stringContaining("resourceExtname =~ /^\\.(patch|diff)$/"),
    }));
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
      "intellijGit.addToVcs",
      "intellijGit.toggleBlame",
      "intellijGit.compareWithSameVersion",
      "intellijGit.compareWithRevision",
      "intellijGit.compareWithBranch",
      "intellijGit.showFileHistory",
      "intellijGit.showBlockHistory",
      "intellijGit.showCurrentRevision",
      "intellijGit.rollbackFile",
      "intellijGit.showStagedVersion",
      "intellijGit.compareWithStagedVersion",
      "intellijGit.compareThreeVersions",
      "intellijGit.push",
      "intellijGit.pull",
      "intellijGit.fetch",
      "intellijGit.mergeBranch",
      "intellijGit.showBranches",
      "intellijGit.createBranch",
      "intellijGit.createTag",
      "intellijGit.resetHead",
      "intellijGit.stashChanges",
      "intellijGit.unstashChanges",
      "intellijGit.configureRemotes",
      "intellijGit.cloneRepository",
    ];
    const positions = expected.map((command) => order.indexOf(command));
    expect(positions.every((position) => position >= 0)).toBe(true);
    expect(positions).toEqual([...positions].sort((a, b) => a - b));
    // Git.Add sits above a separator; Git.FileActions … Git.Stage.Local.File.Menu form one group.
    const group = (command: string) => menus["intellijGit.gitMenu"].find((entry) => entry.command === command)!.group!.split("@")[0];
    expect(group("intellijGit.addToVcs")).not.toBe(group("intellijGit.toggleBlame"));
    expect(new Set(expected.slice(1, 12).map(group)).size).toBe(1);
  });

  it("Project View: files get Annotate, folders only the actions that apply to folders (E-02)", () => {
    const when = (command: string) => menus["intellijGit.gitMenu"].find((entry) => entry.command === command)!.when ?? "";
    // Annotate no longer needs editor focus, so the Project View shows it for files.
    expect(when("intellijGit.toggleBlame")).not.toMatch(/^editorTextFocus/);
    expect(when("intellijGit.toggleBlame")).toContain("!explorerResourceIsFolder");
    expect(when("intellijGit.toggleBlame.checked")).toBe("editorTextFocus && intellijGit.blameActive");
    expect(title("intellijGit.toggleBlame.checked")).toBe("✓ Annotate with Git Blame");
    expect(when("intellijGit.rollbackFile")).toBe("");
    expect(when("intellijGit.addToVcs")).toBe("");
    for (const command of ["intellijGit.showStagedVersion", "intellijGit.compareWithStagedVersion", "intellijGit.compareThreeVersions"]) {
      expect(when(command)).toBe("!explorerResourceIsFolder");
    }
    // ij/editor-ij-14b-project-folder-git-menu.png: a folder has Compare with Revision / Branch and
    // Show History; Show Diff and Show Current Revision are shown disabled.
    for (const command of ["intellijGit.compareWithRevision", "intellijGit.compareWithBranch", "intellijGit.showFileHistory"]) {
      expect(when(command)).toBe("");
    }
    for (const command of ["intellijGit.compareWithSameVersion", "intellijGit.showCurrentRevision"]) {
      expect(when(command)).toBe("");
      expect((contributes.commands as any[]).find((entry) => entry.command === command).enablement).toBe("!explorerResourceIsFolder");
    }
    expect(menus["intellijGit.gitMenu"].some((entry) => entry.command === "intellijGit.closeAnnotations")).toBe(false);
  });

  it("annotation Options ▸ Ignore Whitespaces follows its setting (E-04)", () => {
    const options = menus["intellijGit.annotationOptionsMenu"];
    expect(options.slice(0, 2)).toEqual([
      expect.objectContaining({ command: "intellijGit.annotate.ignoreWhitespaces.enable", when: "!config.intellijGit.annotate.ignoreWhitespaces" }),
      expect.objectContaining({ command: "intellijGit.annotate.ignoreWhitespaces.disable", when: "config.intellijGit.annotate.ignoreWhitespaces" }),
    ]);
    expect(title("intellijGit.annotate.ignoreWhitespaces.disable")).toBe("✓ Ignore Whitespaces");
    expect(configProperty("intellijGit.annotate.ignoreWhitespaces").default).toBe(true);
  });

  it("puts Annotate with Git Blame first in the line number menu and annotation actions behind it", () => {
    const lineNumber = menus["editor/lineNumber/context"];
    expect(lineNumber[0]).toMatchObject({ command: "intellijGit.toggleBlame", group: "0_intellijGit_1annotate@1" });
    // On a line not committed yet (ij/editor-ij-06b-uncommitted-popup.png): Copy Revision Number and
    // Show in File History are hidden, Show Diff and Annotate Revision disabled, Annotate Previous Revision enabled.
    for (const command of ["intellijGit.copyRevisionNumber", "intellijGit.showInFileHistory"]) {
      expect(lineNumber.find((entry) => entry.command === command)?.when).toContain("editorLineNumber not in intellijGit.blameUnannotatedLines");
    }
    for (const command of ["intellijGit.showDiffFromAnnotation", "intellijGit.annotateRevision"]) {
      expect(lineNumber.find((entry) => entry.command === command)?.when).toBe("intellijGit.blameActive");
      expect((manifest.contributes!.commands as any[]).find((entry) => entry.command === command).enablement)
        .toBe("editorLineNumber not in intellijGit.blameUnannotatedLines");
    }
    expect(lineNumber.find((entry) => entry.command === "intellijGit.annotatePreviousRevision")?.when).toBe("intellijGit.blameActive");
    // AnnotateToggleAction.doAnnotate (ij/editor-ij-03-gutter-popup.png): Close Annotations, Show Diff, View ▸,
    // Copy Revision Number ─ Annotate Revision, Annotate Previous Revision, Show in File History, Options ▸.
    const order = [...lineNumber].filter((entry) => entry.when?.startsWith("intellijGit.blameActive"))
      .sort((a, b) => a.group!.localeCompare(b.group!, "en", { numeric: true }))
      .map((entry) => entry.command ?? entry.submenu);
    expect(order).toEqual([
      "intellijGit.closeAnnotations", "intellijGit.showDiffFromAnnotation", "intellijGit.annotationViewMenu",
      "intellijGit.copyRevisionNumber", "intellijGit.annotateRevision", "intellijGit.annotatePreviousRevision",
      "intellijGit.showInFileHistory", "intellijGit.annotationOptionsMenu",
    ]);
    expect(new Set(order.map((command) => lineNumber.find((entry) => (entry.command ?? entry.submenu) === command)!.group!.split("@")[0])))
      .toEqual(new Set(["0_intellijGit_1annotate", "0_intellijGit_2revision"]));
  });

  it("builds View ▸ and Options ▸ of the annotation popup like AnnotateActionGroup (B.9, E-03)", () => {
    const visible = (menu: string, config: Record<string, unknown>) => menus[menu]
      .filter((entry: any) => {
        if (!entry.when) return true;
        const match = /^(!?)config\.intellijGit\.([\w.]+)(?: (==|!=) '(\w+)')?$/.exec(entry.when)!;
        const value = config[match[2]];
        const result = match[3] ? (match[3] === "==" ? value === match[4] : value !== match[4]) : !!value;
        return match[1] ? !result : result;
      })
      .map((entry: any) => entry.command ? title(entry.command) : entry.submenu);
    const defaults = {
      "annotate.showRevision": false, "annotate.showDate": true, "annotate.showAuthor": true, "annotate.showCommitNumber": false,
      "annotate.showDiffOnHover": true, "annotate.colors": "order", "annotate.names": "lastname",
      "annotate.ignoreWhitespaces": true, "annotate.detectMovements": "none", "annotate.showCommitTimestamp": false,
    };
    for (const [key, value] of Object.entries(defaults)) expect(configProperty(`intellijGit.${key}`).default).toBe(value);
    // ij/editor-ij-03b-gutter-view.png, 05-colors.png, 05-options.png
    expect(visible("intellijGit.annotationViewMenu", defaults)).toEqual([
      "Revision", "✓ Date", "✓ Author", "Commit number", "intellijGit.annotationColorsMenu", "intellijGit.annotationNamesMenu",
      "✓ Show Diff On Hover",
    ]);
    expect(visible("intellijGit.annotationColorsMenu", defaults)).toEqual(["Author", "✓ Order", "Hide"]);
    expect(visible("intellijGit.annotationNamesMenu", defaults)).toEqual(["Initials", "✓ Last Name", "First Name", "Full Name", "Email"]);
    expect(visible("intellijGit.annotationOptionsMenu", defaults)).toEqual([
      "✓ Ignore Whitespaces", "Detect Movements Within File", "Detect Movements Across Files", "Show Commit Timestamp",
    ]);
    expect(visible("intellijGit.annotationOptionsMenu", { ...defaults, "annotate.detectMovements": "outer" }).slice(1, 3))
      .toEqual(["✓ Detect Movements Within File", "✓ Detect Movements Across Files"]);
    // ToggleInner off = NONE; ToggleOuter on = OUTER, off = INNER.
    const item = (command: string) => ANNOTATION_MENU_ITEMS.find((entry) => entry.command === command)!;
    expect(item("intellijGit.annotate.options.detectWithinFile")).toMatchObject({ set: "inner", unset: "none" });
    expect(item("intellijGit.annotate.options.detectAcrossFiles")).toMatchObject({ set: "outer", unset: "inner" });
    expect((manifest as any).contributes.submenus).toEqual(expect.arrayContaining([
      { id: "intellijGit.annotationColorsMenu", label: "Colors" }, { id: "intellijGit.annotationNamesMenu", label: "Names" },
    ]));
  });

  it("uses IntelliJ action texts for command titles", () => {
    expect(title("intellijGit.toggleBlame")).toBe("Annotate with Git Blame");
    expect(title("intellijGit.showFileHistory")).toBe("Show History");
    expect(title("intellijGit.showBlockHistory")).toBe("Show History for Selection…");
    expect(title("intellijGit.completeMerge")).toBe("Commit merge");
    expect(title("intellijGit.rebaseContinue")).toBe("Continue Rebase");
    expect(title("intellijGit.cherryPickAbort")).toBe("Abort Cherry-Pick");
    expect(title("intellijGit.compareWithBranch")).toBe("Compare with Branch or Tag…");
    expect(title("intellijGit.compareWithSameVersion")).toBe("Show Diff");
    expect(title("intellijGit.compareThreeVersions")).toBe("Compare HEAD, Staged and Local Versions");
    expect(title("intellijGit.updateProject")).toBe("Update Project…");
    expect(configProperty("intellijGit.blameEnabled")).toBeUndefined();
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

  it("offers Commit All when Nothing Is Staged in the Commit view's options menu, checked by its state", () => {
    // Git.Stage.ToggleCommitAll is in CommitView.GearActions, not in View Options.
    const viewTitle = (menus as Record<string, Array<{ command: string; when?: string; group?: string }>>)["view/title"] ?? [];
    const entry = (command: string) => viewTitle.find((item) => item.command === command);
    expect(entry("intellijGit.commitAll.enable")?.when).toBe("view == intellijGit.commitPanel && !intellijGit.commitAllEnabled");
    expect(entry("intellijGit.commitAll.disable")?.when).toBe("view == intellijGit.commitPanel && intellijGit.commitAllEnabled");
    expect(entry("intellijGit.commitAll.enable")?.group).not.toMatch(/^navigation/);
    const title = (command: string) => manifest.contributes?.commands?.find((item) => item.command === command) as { title?: string } | undefined;
    expect(title("intellijGit.commitAll.enable")?.title).toBe("Commit All when Nothing Is Staged");
    expect(title("intellijGit.commitAll.disable")?.title).toBe("✓ Commit All when Nothing Is Staged");
    const palette = new Map(menus.commandPalette.map((item) => [item.command, item.when]));
    expect(palette.get("intellijGit.commitAll.enable")).toBe("false");
    expect(palette.get("intellijGit.commitAll.disable")).toBe("false");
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

  it("change markers: peek actions in IntelliJ's order, Rollback Lines only in the editor", () => {
    const contributes = manifest.contributes as any;
    const peek = (contributes.menus["scm/change/title"] as Array<{ command: string; group: string; when: string }>)
      .slice().sort((a, b) => a.group.localeCompare(b.group)).reverse();
    // VS Code shows these actions in reverse menu order.
    expect(peek.map((entry) => entry.command)).toEqual([
      "intellijGit.lineStatus.rollback", "intellijGit.lineStatus.showDiff", "intellijGit.lineStatus.copy",
      "intellijGit.lineStatus.stage", "intellijGit.lineStatus.unstage",
    ]);
    expect(peek.every((entry) => entry.when.startsWith("originalResourceScheme == intellij-git"))).toBe(true);
    const rollbackLines = manifest.contributes?.keybindings?.find((binding) => binding.command === "intellijGit.rollbackLines");
    // ⌥⌘Z is Unstage in the Commit view; the editor binding needs editor focus.
    expect(rollbackLines).toMatchObject({ mac: "cmd+alt+z", key: "ctrl+alt+z" });
    expect(rollbackLines?.when).toContain("editorTextFocus");
    expect(configProperty("intellijGit.lineStatusMarkers").default).toBe("auto");
    expect(configProperty("intellijGit.fileStatusColors").default).toBe("auto");
  });
});
