<p align="center">
  <img src="images/icon.png" width="112" alt="IntelliJ Git 图标">
</p>

<h1 align="center">IntelliJ Git for VS Code</h1>

<p align="center">
  <b>把 IntelliJ IDEA / Android Studio 的 Git 工具窗口搬到 VS Code 和 Cursor。</b><br>
  带提交图的 Git Log、支持变更列表的 Commit 面板、分支弹窗和三栏合并窗口。
</p>

<p align="center">
  <a href="https://marketplace.visualstudio.com/items?itemName=senjanson.intellij-git"><img src="https://img.shields.io/badge/VS%20Code-Marketplace-007ACC?logo=visualstudiocode&logoColor=white" alt="VS Code Marketplace"></a>
  <a href="https://open-vsx.org/extension/senjanson/intellij-git"><img src="https://img.shields.io/open-vsx/v/senjanson/intellij-git?label=Open%20VSX&color=A60EE5&logo=eclipseide&logoColor=white" alt="Open VSX"></a>
  <a href="https://github.com/senjanson/intellij-git/releases/latest"><img src="https://img.shields.io/badge/download-.vsix-2EA043?logo=github&logoColor=white" alt="下载 .vsix"></a>
  <a href="LICENSE"><img src="https://img.shields.io/github/license/senjanson/intellij-git" alt="许可证"></a>
</p>

<p align="center"><a href="README.md">English</a> | 简体中文</p>

![VS Code 里的 Commit 面板、Git Log 和 diff](images/overview.png)

**从 IntelliJ IDEA、Android Studio、WebStorm 或 PyCharm 换到 VS Code / Cursor？** Git 的用法不用重新学。IntelliJ Git 照着 IntelliJ 的 Git 集成（`git4idea`）一个面板一个面板地重做：布局一样，对话框一样，快捷键也一样。

- **Git Log**：彩色提交图、分支树、筛选和提交详情都在一个面板里。
- **Commit 面板**：按暂存区分组，或者用 IntelliJ 的**变更列表（changelist）**，还有 Shelf、Stash 和 Amend。
- **分支弹窗**：搜索、切换、新建、合并、变基分支，不用敲 Git 命令。
- **冲突对话框和三栏合并窗口**：一键"应用不冲突的改动"，每处改动都有接受箭头。
- **Git Blame 注解**、行改动标记和文件历史，直接在编辑器里看。
- 支持 **VS Code** 和 **Cursor**（以及其他 VS Code 分支），macOS、Windows、Linux 都能用。

## 提交改动

在面板里选文件、看 diff、写提交说明，不用切换窗口。提交后 Git Log 里马上能看到新提交。

![暂存文件、写提交说明并提交](images/demo-commit.gif)

- 已暂存和未暂存的改动按仓库和目录分组，也可以像 IntelliJ 一样用**变更列表**。
- Commit、Commit and Push（`Cmd+K` / `Ctrl+K`、`Cmd+Alt+K` / `Ctrl+Alt+K`）、Amend、Sign-off、GPG 签名、提交说明历史。
- Rollback、Shelve 和 Unshelve、Stash 和 Unstash、创建和应用补丁。
- 合并、变基、Cherry-pick、Revert 进行中时显示提示条，可以继续或中止。
- 活动栏图标上显示改动文件数。

## 在 Git Log 里查看历史

打开底部面板的 **Git** 标签页（`Cmd+9` / `Alt+9`），所有分支画在同一张图上。点提交看详情，搜索提交说明，或者按分支、作者、日期、路径筛选。

![选中提交、搜索提交说明、按分支筛选](images/demo-log.gif)

- 提交图上标出分支和标签，当前分支高亮。
- Log 旁边是分支树（本地、远程、标签、收藏），分隔条可以拖动。
- 按分支、作者、日期、路径筛选；按文本、哈希或正则表达式搜索。
- 提交详情：改动文件树、完整提交说明、作者，以及包含这个提交的分支。
- 提交操作：Cherry-pick（可以一次选多个提交）、Revert、Reset、Undo Commit、新建分支或标签、交互式变基、比较分支。
- 可以开多个 Log 标签页，也能查看其他仓库的 Log。

## 切换和管理分支

点状态栏上的分支名打开分支弹窗。输入文字搜索，选中分支后选择要做的操作。

![搜索分支、切换过去，再新建一个分支](images/demo-branch.gif)

- 和 IntelliJ 一样分成最近使用、收藏、本地、远程、标签几组。
- 分支操作：Checkout、从它新建分支、Checkout 并变基、比较、和工作区比较、变基到、合并进来、Push、重命名、删除。
- **Smart Checkout**：本地改动挡住切换时，可以先 Stash 再切换，或者丢弃改动后切换。
- Update Project（`Cmd+T` / `Ctrl+T`）、Fetch、Pull、Push 对话框，远程仓库、Worktree 和子模块管理。

![分支弹窗](images/branches.png)

## 解决合并冲突

合并、变基或 Cherry-pick 遇到冲突时，IntelliJ 的 **Conflicts** 对话框会列出冲突文件。可以整份接受某一方，也可以打开三栏合并窗口逐处解决。

![合并分支、解决冲突并完成合并](images/demo-merge.gif)

- 整个文件接受自己或对方的版本，或者一次解决所有简单冲突。
- 三栏合并窗口：左边是自己的版本，中间是结果，右边是对方的版本，三栏的改动互相对应。
- 一键应用左边、右边或两边所有不冲突的改动。
- 每处改动都有接受、忽略、追加箭头，结果栏可以直接编辑。
- 应用完一个文件会自动打开下一个冲突文件；点 "Accept and Finish" 完成合并。

![三栏合并窗口](images/merge.png)

## 编辑器里的 Blame 和改动

![Git Blame 注解和提交详情](images/annotate.png)

- 行号旁边的 **Annotate with Git Blame**：作者、日期、版本、按作者着色、识别移动的代码。鼠标悬停在注解上显示提交详情。
- 行改动标记，单处改动可以 Rollback、Stage、Show Diff；用 `Ctrl+Alt+Shift+↓/↑` 在改动之间跳转。
- 文件历史和选中代码的历史；和分支、标签或某个版本比较。
- 在 diff 编辑器里逐行暂存、取消暂存和还原。

## 开始使用

需要 `PATH` 里有 Git，VS Code 1.85 及以上，或者 Cursor。

1. 安装插件：
   - **VS Code**：在 [Visual Studio Marketplace](https://marketplace.visualstudio.com/items?itemName=senjanson.intellij-git) 安装 **IntelliJ Git for VS Code**，或者在 Quick Open 里运行 `ext install senjanson.intellij-git`。
   - **Cursor 和其他 VS Code 分支**：在扩展视图里搜索 `@id:senjanson.intellij-git`，或者从 [Open VSX](https://open-vsx.org/extension/senjanson/intellij-git) 安装。直接搜 *IntelliJ Git* 也能搜到，但 Cursor 按安装量排序，它可能排在列表靠后的位置。
   - **手动安装**：从[最新 Release](https://github.com/senjanson/intellij-git/releases/latest) 下载 `.vsix` 文件，在命令面板里运行 **Extensions: Install from VSIX…**。
2. 打开一个 Git 仓库所在的文件夹。
3. 点活动栏上的 **IntelliJ Git** 图标打开 Commit 面板（`Cmd+0` / `Alt+0`），打开底部面板的 **Git** 标签页查看 Git Log（`Cmd+9` / `Alt+9`）。

如果同时启用了 VS Code 自带的 Git 扩展，IntelliJ Git 会关掉自己的行改动标记和文件颜色，避免重复显示，并提示是否停用自带扩展。

## 快捷键

和 IntelliJ 的默认 keymap 一致：Mac 上对应 macOS keymap，Windows 和 Linux 对应默认 keymap。

| 功能 | macOS | Windows / Linux |
|------|-------|-----------------|
| Commit | `Cmd+K` | `Ctrl+K` |
| Commit and Push | `Cmd+Alt+K` | `Ctrl+Alt+K` |
| Push | `Cmd+Shift+K` | `Ctrl+Shift+K` |
| Update Project | `Cmd+T` | `Ctrl+T` |
| Git Log | `Cmd+9` | `Alt+9` |
| Commit 面板 | `Cmd+0` | `Alt+0` |
| VCS Operations 弹窗 | `Ctrl+V` | ``Alt+` `` |
| 分支弹窗 | 点状态栏上的分支名 | ``Ctrl+Shift+` `` |
| New Branch | `Cmd+Alt+N` | `Ctrl+Alt+N` |
| 下一处 / 上一处改动 | `Ctrl+Alt+Shift+↓/↑` | `Ctrl+Alt+Shift+↓/↑` |
| Rollback Lines | `Cmd+Alt+Z` | `Ctrl+Alt+Z` |

## 设置

| 设置 | 说明 |
|------|------|
| `intellijGit.maxLogCount` | Git Log 最多加载的提交数（默认 1000）。 |
| `intellijGit.dateFormat` | 提交列表里的日期格式。 |
| `intellijGit.annotate.*` | Blame 注解显示什么：名字、颜色、版本、日期、作者、提交序号，以及空白和移动代码的处理方式。 |
| `intellijGit.lineStatusMarkers` | 编辑器行号旁的改动标记，带 Rollback、Stage、Unstage、Show Diff 和 Copy。`auto` 表示启用自带 Git 扩展时关闭。 |
| `intellijGit.fileStatusColors` | 资源管理器、编辑器标签页和 Quick Open 里的文件状态颜色。`auto` 同上。 |

## 常见问题

**一定要停用 VS Code 自带的 Git 扩展吗？**
不用。两个可以同时启用，这时 IntelliJ Git 会隐藏自己的行改动标记和文件颜色，避免显示两遍。想用 IntelliJ Git 的标记和颜色，就停用自带扩展。

**Cursor 能用吗？**
能。在 Cursor 的扩展视图里搜索 `@id:senjanson.intellij-git` 安装，或者用最新 Release 里的 `.vsix` 文件安装。

**Git Log 在哪里？**
在底部面板的 **Git** 标签页。按 `Cmd+9`（macOS）或 `Alt+9`（Windows 和 Linux）打开。

**有些地方和 IntelliJ 不一样。**
这个项目以 IntelliJ 的行为为准。欢迎[提 issue](https://github.com/senjanson/intellij-git/issues)，简单描述一下，方便的话附上 IntelliJ 里的截图。

## 从源码构建

```bash
npm install
npm run build        # 开发构建，输出到 dist/
npm test             # 单元测试
npx @vscode/vsce package
```

## 许可证

[MIT](LICENSE)

IntelliJ IDEA、Android Studio、WebStorm 和 PyCharm 是其各自所有者的商标。本项目与 JetBrains、Google 没有关联，也未获得其认可。
