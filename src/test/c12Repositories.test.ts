import { describe, expect, it, vi } from "vitest";
import * as fs from "fs";
import * as path from "path";

// C12 / LA-09: the Repositories tool window keeps a tab per opened revision
// ("<root> at <hash>", tab.title.repo.root.name.at.revision); the same revision reuses its tab.

const executeCommand = vi.fn();
const views: any[] = [];
const commands = new Map<string, (...args: any[]) => unknown>();

vi.mock("vscode", () => ({
  window: {
    createTreeView: vi.fn((id: string) => {
      const view = { id, title: "", visible: true, selection: [] as any[], dispose() {} };
      views.push(view);
      return view;
    }),
  },
  commands: {
    executeCommand,
    registerCommand: (id: string, handler: (...args: any[]) => unknown) => {
      commands.set(id, handler);
      return { dispose() {} };
    },
  },
  EventEmitter: class {
    event = () => ({ dispose() {} });
    fire() {}
  },
  TreeItem: class {},
  TreeItemCollapsibleState: { Collapsed: 1, None: 0 },
  ThemeIcon: { Folder: "folder", File: "file" },
  Uri: { file: (fsPath: string) => ({ fsPath }) },
}));

describe("Repositories: a tab per revision", () => {
  it("opens new revisions in new tabs, reuses a revision's tab, and closes a tab", async () => {
    const { registerRepositoryBrowser, showRepositoryBrowser } = await import("../providers/RepositoryBrowser");
    registerRepositoryBrowser({ subscriptions: [] } as any);
    expect(views.map((view) => view.id)).toEqual([
      "intellijGit.repositoryBrowser", "intellijGit.repositoryBrowser2", "intellijGit.repositoryBrowser3",
      "intellijGit.repositoryBrowser4", "intellijGit.repositoryBrowser5",
    ]);
    const service = { workspaceRoot: "/w/alpha" } as any;
    await showRepositoryBrowser(service, "1111111111");
    await showRepositoryBrowser(service, "2222222222");
    expect(views.slice(0, 2).map((view) => view.title)).toEqual(["alpha at 11111111", "alpha at 22222222"]);
    expect(executeCommand).toHaveBeenCalledWith("setContext", "intellijGit.repositoryBrowserOpen2", true);
    executeCommand.mockClear();
    await showRepositoryBrowser(service, "1111111111");
    expect(executeCommand).toHaveBeenCalledWith("intellijGit.repositoryBrowser.focus");
    await commands.get("intellijGit.repositoryBrowser.close2")!();
    expect(executeCommand).toHaveBeenCalledWith("setContext", "intellijGit.repositoryBrowserOpen2", false);
    // The closed tab is the next free one.
    await showRepositoryBrowser(service, "3333333333");
    expect(views[1].title).toBe("alpha at 33333333");
  });

  it("package.json declares the tabs, their Close and Compare with Local for all of them", () => {
    const pkg = JSON.parse(fs.readFileSync(path.resolve(__dirname, "../../package.json"), "utf8"));
    const ids = pkg.contributes.views["intellij-git-repositories"].map((view: any) => view.id);
    expect(ids).toEqual(views.map((view) => view.id));
    const titleMenus = pkg.contributes.menus["view/title"].filter((menu: any) => /repositoryBrowser\.close/.test(menu.command));
    expect(titleMenus).toHaveLength(5);
    const compare = pkg.contributes.menus["view/item/context"].find((menu: any) => menu.command === "intellijGit.repositoryBrowser.compareWithLocal");
    expect(compare.when).toContain("[2-5]?");
  });
});
