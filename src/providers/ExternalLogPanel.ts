import * as vscode from "vscode";
import * as fs from "fs";
import * as path from "path";
import { GitService } from "../git/GitService";
import { isGitRootDirectory, resolveGitCommonDir, resolveGitDir } from "../git/GitPaths";
import { GitLogPanelProvider } from "./GitLogPanelProvider";

/**
 * Git.Log ("Open External Git Repository Log…", GitShowExternalLogAction): the log of Git
 * repositories outside the project, in a tab of its own named "Log (<root>)" ("+" for several
 * roots, "-1", "-2"… when the name is taken) with the description "Log for <paths>". IntelliJ
 * adds that tab to the Git tool window; VS Code cannot add a view at runtime, so it is an
 * editor tab running a Git Log of its own.
 */
export class ExternalLogPanel {
  private static readonly _viewType = "intellijGit.externalLog";
  private static readonly _open: ExternalLogPanel[] = [];

  private readonly _panel: vscode.WebviewPanel;
  private readonly _provider: GitLogPanelProvider;
  private readonly _disposables: vscode.Disposable[] = [];

  /** getGitRootsFromUser: the chosen folders that are Git roots. */
  static gitRoots(folders: string[]): string[] {
    return folders.map((folder) => path.resolve(folder)).filter((folder) => {
      try {
        return fs.statSync(folder).isDirectory() && isGitRootDirectory(folder);
      } catch {
        return false;
      }
    });
  }

  /** calcTabName: "Log (name)" or "Log (name+)", unique among the open external logs. */
  static tabName(roots: string[], taken: string[]): string {
    const name = `Log (${path.basename(roots[0])}${roots.length > 1 ? "+" : ""})`;
    let candidate = name;
    for (let count = 1; taken.includes(candidate); count++) candidate = `${name}-${count}`;
    return candidate;
  }

  /** selectAlreadyOpened: a log of the same roots is shown again; otherwise a new one opens. */
  static show(extensionUri: vscode.Uri, roots: string[]): ExternalLogPanel {
    const key = [...roots].sort().join("\n");
    const existing = ExternalLogPanel._open.find((panel) => panel._key === key);
    if (existing) {
      existing._panel.reveal();
      return existing;
    }
    const title = ExternalLogPanel.tabName(roots, ExternalLogPanel._open.map((panel) => panel._panel.title));
    const panel = new ExternalLogPanel(extensionUri, roots, key, title);
    ExternalLogPanel._open.push(panel);
    return panel;
  }

  /**
   * Vcs.Log.OpenAnotherTabInEditor ("Open New Git Log Editor Tab"): a new log of the project in an
   * editor tab each time, named like a Log tab without filters (VcsLogTabsUtil.getFullName: "Log").
   */
  static showEditorTab(extensionUri: vscode.Uri, roots: string[]): ExternalLogPanel {
    const panel = new ExternalLogPanel(extensionUri, roots, `editor:${++ExternalLogPanel._editorTabs}`, "Log");
    ExternalLogPanel._open.push(panel);
    return panel;
  }

  private static _editorTabs = 0;

  private constructor(extensionUri: vscode.Uri, roots: string[], private readonly _key: string, title: string) {
    const services = new Map(roots.map((root) => [root, new GitService(root)]));
    const first = services.get(roots[0])!;
    this._provider = new GitLogPanelProvider(extensionUri, first, () => first);
    this._provider.externalLog = true;
    if (roots.length > 1) {
      const sorted = [...roots].sort();
      const base = commonDirectory(sorted);
      this._provider.setProject(() => ({ base, roots: sorted, service: (root) => services.get(root) ?? first }));
    }
    this._panel = vscode.window.createWebviewPanel(ExternalLogPanel._viewType, title, vscode.ViewColumn.Active, {
      enableScripts: true,
      retainContextWhenHidden: true,
      localResourceRoots: [vscode.Uri.joinPath(extensionUri, "dist"), vscode.Uri.joinPath(extensionUri, "resources")],
    });
    this._panel.iconPath = new vscode.ThemeIcon("git-commit");
    const panel = this._panel;
    const viewLike = {
      viewType: GitLogPanelProvider.viewType,
      webview: this._panel.webview,
      get visible() { return panel.visible; },
      onDidDispose: this._panel.onDidDispose,
      onDidChangeVisibility: this._panel.onDidChangeViewState,
      title,
      // git.log.external.tab.description
      description: `Log for ${roots.join("\n")}`,
      show: (preserveFocus?: boolean) => this._panel.reveal(undefined, preserveFocus),
    } as unknown as vscode.WebviewView;
    this._provider.resolveWebviewView(viewLike, { state: undefined }, new vscode.CancellationTokenSource().token);
    // The log follows the repositories (VcsLogManager's refresher).
    let timer: ReturnType<typeof setTimeout> | undefined;
    const refresh = () => {
      if (timer) clearTimeout(timer);
      timer = setTimeout(() => void this._provider.refresh().catch(() => undefined), 300);
    };
    for (const root of roots) {
      for (const [base, pattern] of logWatchPatterns(root)) {
        const watcher = vscode.workspace.createFileSystemWatcher(new vscode.RelativePattern(vscode.Uri.file(base), pattern));
        this._disposables.push(watcher, watcher.onDidChange(refresh), watcher.onDidCreate(refresh), watcher.onDidDelete(refresh));
      }
    }
    this._disposables.push(this._panel.onDidDispose(() => {
      if (timer) clearTimeout(timer);
      const index = ExternalLogPanel._open.indexOf(this);
      if (index >= 0) ExternalLogPanel._open.splice(index, 1);
      while (this._disposables.length) this._disposables.pop()?.dispose();
    }));
  }

  get title(): string {
    return this._panel.title;
  }
}

function commonDirectory(paths: string[]): string {
  let common = path.dirname(paths[0]);
  while (!paths.every((candidate) => candidate === common || candidate.startsWith(common.endsWith(path.sep) ? common : common + path.sep))) {
    const parent = path.dirname(common);
    if (parent === common) break;
    common = parent;
  }
  return common;
}

/**
 * What the log of a repository follows (GitRepositoryFiles): HEAD and the index in its own Git
 * directory, the refs and packed-refs in the common one — for a linked worktree or a submodule the
 * `.git` entry is a file naming them elsewhere (resolveGitDir / resolveGitCommonDir).
 */
export function logWatchPatterns(root: string): Array<[base: string, pattern: string]> {
  let gitDir: string;
  let commonDir: string;
  try {
    gitDir = resolveGitDir(root);
    commonDir = resolveGitCommonDir(root);
  } catch {
    // An unreadable `.git` entry: the usual layout.
    gitDir = commonDir = path.join(root, ".git");
  }
  if (path.resolve(gitDir) === path.resolve(commonDir)) return [[gitDir, "{HEAD,refs/**,packed-refs,index}"]];
  return [[gitDir, "{HEAD,index}"], [commonDir, "{refs/**,packed-refs}"]];
}
