<p align="center">
  <img src="images/icon.png" width="112" alt="IntelliJ Git icon">
</p>

<h1 align="center">IntelliJ Git for VS Code</h1>

<p align="center">
  <b>The Git tool windows of IntelliJ IDEA and Android Studio, in VS Code and Cursor.</b><br>
  Git Log with a commit graph, a Commit panel with changelists, the branches popup and a three-pane merge window.
</p>

<p align="center">
  <a href="https://marketplace.visualstudio.com/items?itemName=senjanson.intellij-git"><img src="https://img.shields.io/badge/VS%20Code-Marketplace-007ACC?logo=visualstudiocode&logoColor=white" alt="VS Code Marketplace"></a>
  <a href="https://open-vsx.org/extension/senjanson/intellij-git"><img src="https://img.shields.io/open-vsx/v/senjanson/intellij-git?label=Open%20VSX&color=A60EE5&logo=eclipseide&logoColor=white" alt="Open VSX"></a>
  <a href="https://github.com/senjanson/intellij-git/releases/latest"><img src="https://img.shields.io/badge/download-.vsix-2EA043?logo=github&logoColor=white" alt="Download the .vsix"></a>
  <a href="https://github.com/senjanson/intellij-git/blob/main/LICENSE"><img src="https://img.shields.io/github/license/senjanson/intellij-git" alt="License"></a>
</p>

<p align="center">English | <a href="https://github.com/senjanson/intellij-git/blob/main/README.zh-CN.md">简体中文</a></p>

![Commit panel, Git Log and diff in VS Code](images/overview.png)

**Moving from IntelliJ IDEA, Android Studio, WebStorm or PyCharm to VS Code or Cursor?** Bring your Git workflow with you. IntelliJ Git rebuilds the IntelliJ Git integration (`git4idea`) panel by panel: the same layouts, the same dialogs, the same keyboard shortcuts.

- **Git Log** with a colored commit graph, branches tree, filters and commit details, all in one panel.
- **Commit panel** with staged and unstaged changes or IntelliJ-style **changelists**, shelf, stash and amend.
- **Branches popup** to search, check out, create, merge and rebase branches without typing Git commands.
- **Conflicts dialog and three-pane merge window**, with "Apply non-conflicting changes" and per-change arrows.
- **Annotate with Git Blame**, line change markers and file history right in the editor.
- Works in **VS Code** and **Cursor** (and other VS Code forks), on macOS, Windows and Linux.

## Commit your changes

Pick the files to commit, check the diff and write the message without leaving the panel. New commits show up in the Git Log right away.

![Staging a file, writing a message and committing](images/demo-commit.gif)

- Staged and unstaged changes grouped by repository and directory, or **changelists** like in IntelliJ.
- Commit, Commit and Push (`Cmd+K` / `Ctrl+K`, `Cmd+Alt+K` / `Ctrl+Alt+K`), amend, sign-off, GPG signing and commit message history.
- Rollback, shelve and unshelve, stash and unstash, create and apply patches.
- Merge, rebase, cherry-pick and revert banners with Continue and Abort actions.
- A badge on the activity bar with the number of changed files.

## Explore history in the Git Log

Open the **Git** tab in the panel (`Cmd+9` / `Alt+9`) to see every branch on one graph. Click a commit for its details, search the messages, or filter the log by branch, user, date and path.

![Selecting a commit, searching the log and filtering by branch](images/demo-log.gif)

- Commit graph with branch and tag labels; the current branch is highlighted.
- Branches tree (local, remote, tags, favorites) next to the log, with a draggable splitter.
- Filter by branch, user, date and path; search by text, hash or regular expression.
- Commit details: changed files as a tree, full message, author, and the branches that contain the commit.
- Commit actions: cherry-pick (several commits at once), revert, reset, undo commit, new branch or tag, interactive rebase, compare branches.
- Several log tabs, and logs of other repositories.

## Switch and manage branches

Click the branch name in the status bar to open the branches popup. Type to search, pick a branch and choose what to do with it.

![Searching for a branch, checking it out and creating a new branch](images/demo-branch.gif)

- Recent branches, favorites, and local, remote and tag groups, as in IntelliJ.
- Per-branch actions: checkout, new branch from, checkout and rebase, compare, show diff with the working tree, rebase onto, merge into, push, rename, delete.
- **Smart checkout**: when local changes are in the way, stash them and check out, or discard them.
- Update Project (`Cmd+T` / `Ctrl+T`), Fetch, Pull and Push dialogs, remotes, worktrees and submodules.

![Branches popup](images/branches.png)

## Resolve merge conflicts

When a merge, rebase or cherry-pick stops on conflicts, IntelliJ's **Conflicts** dialog lists the files. Accept one side, or open the three-pane merge window and resolve change by change.

![Merging a branch, resolving the conflicts and finishing the merge](images/demo-merge.gif)

- Accept yours or theirs for a whole file, or resolve all simple conflicts at once.
- Three-pane merge window: your version, the result and theirs, with the changes linked between panes.
- "Apply non-conflicting changes" from the left, the right or both sides in one click.
- Accept, ignore and append arrows on every change, and a result pane you can edit.
- The next conflicted file opens after you apply a file; "Accept and Finish" completes the merge.

![Three-pane merge window](images/merge.png)

## Blame and changes in the editor

![Git Blame annotations with commit details](images/annotate.png)

- **Annotate with Git Blame** in the gutter: author, date, revision, colors and movement detection. Hover an annotation for the commit details.
- Line status markers with Rollback, Stage and Show Diff for a single change; move between changes with `Ctrl+Alt+Shift+↓/↑`.
- File and selection history; compare with a branch, tag or revision.
- Stage, unstage and revert individual lines from the diff editor.

## Get started

Requires Git on your `PATH` and VS Code 1.85 or later, or Cursor.

1. Install the extension:
   - **VS Code**: install **IntelliJ Git for VS Code** from the [Visual Studio Marketplace](https://marketplace.visualstudio.com/items?itemName=senjanson.intellij-git), or run `ext install senjanson.intellij-git` in Quick Open.
   - **Cursor and other VS Code forks**: search for `@id:senjanson.intellij-git` in the Extensions view, or install it from [Open VSX](https://open-vsx.org/extension/senjanson/intellij-git). A plain search for *IntelliJ Git* also finds it, but Cursor ranks results by install count, so it may be near the bottom of the list.
   - **Manually**: download the `.vsix` file from the [latest release](https://github.com/senjanson/intellij-git/releases/latest) and run **Extensions: Install from VSIX…** from the Command Palette.
2. Open a folder that is a Git repository.
3. Click the **IntelliJ Git** icon in the activity bar for the Commit panel (`Cmd+0` / `Alt+0`), and open the **Git** tab in the panel for the Git Log (`Cmd+9` / `Alt+9`).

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
| Branches popup | click the branch in the status bar | ``Ctrl+Shift+` `` |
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

## FAQ

**Do I have to disable VS Code's built-in Git extension?**
No. Both can run side by side; IntelliJ Git then hides its own change markers and file colors so they don't show up twice. Disable the built-in extension if you want IntelliJ Git's markers and colors instead.

**Does it work in Cursor?**
Yes. Search for `@id:senjanson.intellij-git` in Cursor's Extensions view and install it, or use the `.vsix` file of the latest release.

**Where is the Git Log?**
In the panel at the bottom, in the **Git** tab. Press `Cmd+9` (macOS) or `Alt+9` (Windows and Linux) to open it.

**Something looks different from IntelliJ.**
IntelliJ's behavior is the reference for this project. Please [open an issue](https://github.com/senjanson/intellij-git/issues) with a short description, and a screenshot from IntelliJ if you can.

## Building from source

```bash
npm install
npm run build        # development build into dist/
npm test             # unit tests
npx @vscode/vsce package
```

## License

[MIT](LICENSE)

IntelliJ IDEA, Android Studio, WebStorm and PyCharm are trademarks of their respective owners. This project is not affiliated with or endorsed by JetBrains or Google.
