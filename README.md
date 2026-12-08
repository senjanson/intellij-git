# IntelliJ Git

English | [简体中文](README.zh-CN.md)

Git tools for **VS Code** and **Cursor** that look and work like the Git integration in IntelliJ IDEA and Android Studio. Features, layouts and keyboard shortcuts follow IntelliJ's `git4idea` plugin, so you can keep your IntelliJ habits in VS Code.

![Git Log and Commit panel](images/overview.png)

## Features

### Git Log

- Commit graph with branch and tag labels, the current branch highlighted.
- Branches tree (local, remote, tags, favorites) next to the log, with a draggable splitter.
- Filter by branch, user, date and path; search by text, hash or regular expression.
- Commit details: changed files as a tree, full message, author, and the branches that contain the commit.
- Commit actions: cherry-pick (several commits at once), revert, reset, undo commit, create a branch or tag, interactive rebase, compare branches.
- Several log tabs, and logs of external repositories.

### Commit panel

- Staged and unstaged changes grouped by repository and directory, or **changelists** like in IntelliJ.
- Commit, Commit and Push, amend, sign-off, GPG signing, commit message history.
- Rollback, shelve and unshelve, stash and unstash, create and apply patches.
- Merge, rebase, cherry-pick and revert banners with Continue / Abort actions.
- Activity bar badge with the number of changed files.

### Branches

![Branches popup](images/branches.png)

- **Branches popup** (`Ctrl+Shift+``) with recent branches, favorites and search.
- Per-branch actions: checkout, new branch from, checkout and rebase, compare, rebase onto, merge into, push, rename, delete.
- Update Project, Fetch, Pull and Push dialogs, remotes, worktrees and submodules.

### Resolving conflicts

![Three-pane merge window](images/merge.png)

- IntelliJ's **Conflicts** dialog: accept yours or theirs, or resolve all simple conflicts at once.
- Three-pane merge window with "Apply non-conflicting changes", per-change accept and ignore arrows, and a live result.

### Editor

- **Annotate with Git Blame** in the gutter: author, date, revision, colors, and movement detection.
- Line status markers with rollback, stage and "Show Diff" for a single change.
- File and selection history, compare with branch, tag or revision.
- Stage, unstage and revert individual lines from the diff editor.

## Installation

Requires Git on your `PATH` and VS Code 1.85 or later (or Cursor).

- **VS Code**: install **IntelliJ Git** from the [Visual Studio Marketplace](https://marketplace.visualstudio.com/items?itemName=senjanson.intellij-git), or run `ext install senjanson.intellij-git` in Quick Open.
- **Cursor and other VS Code forks**: install it from [Open VSX](https://open-vsx.org/extension/senjanson/intellij-git) in the Extensions view.
- **Manual**: download the `.vsix` file from the [latest release](https://github.com/senjanson/intellij-git/releases/latest), then run **Extensions: Install from VSIX…** from the Command Palette.

Open the Commit panel from the **IntelliJ Git** icon in the activity bar, and the Git Log from the **Git** tab in the panel (`Cmd+9` / `Alt+9`).

When VS Code's built-in Git extension is also enabled, IntelliJ Git turns off its own change markers and file colors to avoid duplicates, and offers to disable the built-in extension.

## Keyboard shortcuts

They follow IntelliJ's default keymaps: the macOS keymap on Mac, the default keymap on Windows and Linux.

| Action | macOS | Windows / Linux |
|--------|-------|-----------------|
| Commit | `Cmd+K` | `Ctrl+K` |
| Commit and Push | `Cmd+Alt+K` | `Ctrl+Alt+K` |
| Push | `Cmd+Shift+K` | `Ctrl+Shift+K` |
| Update Project | `Cmd+T` | `Ctrl+T` |
| Git Log | `Cmd+9` | `Alt+9` |
| Commit panel | `Cmd+0` | `Alt+0` |
| VCS Operations popup | `Ctrl+V` | ``Alt+` `` |
| Branches popup | — | ``Ctrl+Shift+` `` |
| New Branch | `Cmd+Alt+N` | `Ctrl+Alt+N` |
| Next / Previous Change | `Ctrl+Alt+Shift+↓/↑` | `Ctrl+Alt+Shift+↓/↑` |
| Rollback Lines | `Cmd+Alt+Z` | `Ctrl+Alt+Z` |

## Settings

| Setting | Description |
|---------|-------------|
| `intellijGit.maxLogCount` | Maximum number of commits loaded into the Git Log (default 1000). |
| `intellijGit.dateFormat` | Date format in the commit list. |
| `intellijGit.annotate.*` | What the blame gutter shows: names, colors, revision, date, author, commit number, whitespace and movement handling. |
| `intellijGit.lineStatusMarkers` | Change markers in the editor gutter, with Rollback, Stage, Unstage, Show Diff and Copy. `auto` turns them off while the built-in Git extension is enabled. |
| `intellijGit.fileStatusColors` | File status colors in the Explorer, editor tabs and Quick Open. `auto` works like above. |

## Building from source

```bash
npm install
npm run build        # development build into dist/
npm test             # unit tests
npx @vscode/vsce package
```

## License

[MIT](LICENSE)

IntelliJ IDEA and Android Studio are trademarks of their respective owners. This project is not affiliated with or endorsed by JetBrains or Google.
