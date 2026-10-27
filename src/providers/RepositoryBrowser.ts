import * as path from "path";
import * as vscode from "vscode";
import type { GitService } from "../git/GitService";
import { GitFileContentProvider, executeDiff } from "./GitFileContentProvider";

/**
 * IntelliJ RepositoryBrowser ("Repositories" tool window): the files of a
 * repository at a revision (GitBrowseRepoAtRevisionAction), titled
 * "<root> at <hash>" (tab.title.repo.root.name.at.revision). A file opens
 * read-only; "Compare with Local" is DiffRepoWithLocalAction.
 */
interface RepositoryNode {
  name: string;
  path: string;
  type: "tree" | "blob" | "commit";
}

export const REPOSITORY_BROWSER_VIEW = "intellijGit.repositoryBrowser";
const OPEN_CONTEXT = "intellijGit.repositoryBrowserOpen";

class RepositoryBrowserProvider implements vscode.TreeDataProvider<RepositoryNode> {
  private readonly _onDidChange = new vscode.EventEmitter<RepositoryNode | undefined>();
  readonly onDidChangeTreeData = this._onDidChange.event;
  service?: GitService;
  hash = "";
  /** The nodes this view showed (a menu command gets the node, not the view). */
  readonly nodes = new WeakSet<RepositoryNode>();

  set(service: GitService | undefined, hash: string): void {
    this.service = service;
    this.hash = hash;
    this._onDidChange.fire(undefined);
  }

  getTreeItem(node: RepositoryNode): vscode.TreeItem {
    const root = this.service?.workspaceRoot ?? "";
    const isDir = node.type === "tree";
    const item = new vscode.TreeItem(node.name, isDir ? vscode.TreeItemCollapsibleState.Collapsed : vscode.TreeItemCollapsibleState.None);
    item.resourceUri = vscode.Uri.file(path.join(root, node.path));
    item.iconPath = isDir ? vscode.ThemeIcon.Folder : vscode.ThemeIcon.File;
    item.tooltip = node.path;
    if (node.type === "blob") {
      item.contextValue = "repositoryFile";
      item.command = {
        command: "vscode.open",
        title: "Open",
        arguments: [GitFileContentProvider.createUri(node.path, this.hash, root), { preview: true }],
      };
    }
    return item;
  }

  async getChildren(node?: RepositoryNode): Promise<RepositoryNode[]> {
    if (!this.service || !this.hash) return [];
    if (node && node.type !== "tree") return [];
    const children = await this.service.listTreeEntries(this.hash, node?.path ?? "");
    for (const child of children) this.nodes.add(child);
    return children;
  }
}

/**
 * The Repositories tool window has a tab per opened revision (RepositoryBrowser.showRepositoryBrowser
 * with a new content each time). VS Code views are declared up front: up to five views of the
 * container, each shown while it holds a revision; the sixth replaces the oldest.
 */
interface BrowserSlot {
  id: string;
  context: string;
  provider: RepositoryBrowserProvider;
  view: vscode.TreeView<RepositoryNode>;
  openedAt: number;
}

const SLOT_COUNT = 5;
const slots: BrowserSlot[] = [];

/** The view ids of the slots: the first keeps the original id. */
export function repositoryBrowserViewId(index: number): string {
  return index === 0 ? REPOSITORY_BROWSER_VIEW : `${REPOSITORY_BROWSER_VIEW}${index + 1}`;
}

function slotOf(node: RepositoryNode | undefined): BrowserSlot | undefined {
  return slots.find((slot) => slot.view.selection.includes(node!)) ?? slots.find((slot) => slot.provider.nodes.has(node!));
}

export function registerRepositoryBrowser(context: vscode.ExtensionContext): void {
  for (let index = 0; index < SLOT_COUNT; index++) {
    const provider = new RepositoryBrowserProvider();
    const view = vscode.window.createTreeView(repositoryBrowserViewId(index), { treeDataProvider: provider, showCollapseAll: true });
    const slot: BrowserSlot = { id: repositoryBrowserViewId(index), context: index === 0 ? OPEN_CONTEXT : `${OPEN_CONTEXT}${index + 1}`, provider, view, openedAt: 0 };
    slots.push(slot);
    context.subscriptions.push(view);
  }
  // A tab's close: its content goes away.
  const register = (command: string, index: number) => vscode.commands.registerCommand(command, async () => {
    const slot = slots[index];
    slot.provider.set(undefined, "");
    slot.openedAt = 0;
    await vscode.commands.executeCommand("setContext", slot.context, false);
  });
  context.subscriptions.push(
    register("intellijGit.repositoryBrowser.close", 0),
    register("intellijGit.repositoryBrowser.close2", 1),
    register("intellijGit.repositoryBrowser.close3", 2),
    register("intellijGit.repositoryBrowser.close4", 3),
    register("intellijGit.repositoryBrowser.close5", 4),
  );
  context.subscriptions.push(
    vscode.commands.registerCommand("intellijGit.repositoryBrowser.compareWithLocal", async (node?: RepositoryNode) => {
      const slot = node ? slotOf(node) : slots.find((candidate) => candidate.view.visible && candidate.view.selection.length > 0);
      const target = node ?? slot?.view.selection[0];
      if (!slot?.provider.service || !target || target.type !== "blob") return;
      const root = slot.provider.service.workspaceRoot;
      await executeDiff(GitFileContentProvider.createUri(target.path, slot.provider.hash, root),
        vscode.Uri.file(path.join(root, target.path)),
        `${target.path} (${slot.provider.hash.substring(0, 8)} ↔ Local)`,
      );
    }),
  );
}

/** RepositoryBrowser.showRepositoryBrowser: a tab "<root> at <hash>" (tab.title.repo.root.name.at.revision); the same revision's tab is reused. */
export async function showRepositoryBrowser(service: GitService, hash: string): Promise<void> {
  if (slots.length === 0) throw new Error("Repository browser is not available");
  const slot = slots.find((candidate) => candidate.openedAt > 0 && candidate.provider.service?.workspaceRoot === service.workspaceRoot && candidate.provider.hash === hash)
    ?? slots.find((candidate) => candidate.openedAt === 0)
    ?? [...slots].sort((a, b) => a.openedAt - b.openedAt)[0];
  if (slot.provider.hash !== hash || slot.provider.service?.workspaceRoot !== service.workspaceRoot) slot.provider.set(service, hash);
  slot.openedAt = Date.now();
  slot.view.title = `${path.basename(service.workspaceRoot)} at ${hash.substring(0, 8)}`;
  await vscode.commands.executeCommand("setContext", slot.context, true);
  await vscode.commands.executeCommand(`${slot.id}.focus`);
}
