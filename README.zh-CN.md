# IntelliJ Git

[English](README.md) | 简体中文

给 **VS Code** 和 **Cursor** 用的 Git 插件，界面和用法照着 IntelliJ IDEA / Android Studio 的 Git 集成来做。功能、布局和快捷键都以 IntelliJ 的 `git4idea` 插件为准，在 VS Code 里也能沿用 IntelliJ 的习惯。

![Git Log 和 Commit 面板](images/overview.png)

## 功能

### Git Log

- 提交图，带分支和标签标记，当前分支高亮。
- 日志旁边的分支树（本地、远程、标签、收藏），分隔条可拖动。
- 按分支、作者、日期、路径过滤；按文本、哈希或正则表达式搜索。
- 提交详情：改动文件树、完整提交说明、作者，以及包含这个提交的分支。
- 提交操作：Cherry-pick（可一次选多个）、Revert、Reset、Undo Commit、新建分支或标签、交互式 Rebase、比较分支。
- 可以开多个 Log 标签页，也能查看其他仓库的日志。

### Commit 面板

- 已暂存和未暂存的改动按仓库、目录分组，或者像 IntelliJ 一样用 **Changelist** 管理。
- Commit、Commit and Push、Amend、Sign-off、GPG 签名、提交说明历史。
- Rollback、Shelve / Unshelve、Stash / Unstash、创建和应用补丁。
- 合并、Rebase、Cherry-pick、Revert 进行中时显示横幅，可以继续或中止。
- 活动栏图标上显示改动文件数。

### 分支

![分支弹窗](images/branches.png)

- **分支弹窗**（`Ctrl+Shift+``），有最近使用、收藏和搜索。
- 每个分支的操作：Checkout、从它新建分支、Checkout and Rebase、比较、Rebase onto、合并进当前分支、Push、重命名、删除。
- Update Project、Fetch、Pull、Push 对话框，远程仓库、Worktree 和子模块管理。

### 解决冲突

![三栏合并窗口](images/merge.png)

- IntelliJ 的 **Conflicts** 对话框：接受自己的或对方的版本，或一键解决所有简单冲突。
- 三栏合并窗口：“应用无冲突的改动”、逐块接受或忽略、实时显示合并结果。

### 编辑器

- 行号旁的 **Git Blame 注解**：作者、日期、修订号、配色，能识别代码移动。
- 行改动标记，可以对单处改动 Rollback、Stage、Show Diff。
- 文件历史和选中代码的历史，与分支、标签、修订版本比较。
- 在 Diff 编辑器里按行 Stage、Unstage、Revert。

## 安装

需要已安装 Git（在 `PATH` 里），VS Code 1.85 或更高版本，或者 Cursor。

- **VS Code**：在 [Visual Studio Marketplace](https://marketplace.visualstudio.com/items?itemName=senjanson.intellij-git) 安装 **IntelliJ Git**，或者在 Quick Open 里输入 `ext install senjanson.intellij-git`。
- **Cursor 及其他 VS Code 衍生编辑器**：在扩展视图里从 [Open VSX](https://open-vsx.org/extension/senjanson/intellij-git) 安装。
- **手动安装**：从 [最新 Release](https://github.com/senjanson/intellij-git/releases/latest) 下载 `.vsix` 文件，在命令面板里运行 **Extensions: Install from VSIX…**。

Commit 面板在活动栏的 **IntelliJ Git** 图标里，Git Log 在底部面板的 **Git** 标签页（`Cmd+9` / `Alt+9`）。

如果 VS Code 自带的 Git 扩展也开着，IntelliJ Git 会关掉自己的改动标记和文件颜色，避免重复显示，并提示你可以停用自带的 Git 扩展。

## 快捷键

与 IntelliJ 默认 keymap 一致：Mac 上对应 macOS keymap，Windows 和 Linux 上对应默认 keymap。

| 操作 | macOS | Windows / Linux |
|------|-------|-----------------|
| Commit | `Cmd+K` | `Ctrl+K` |
| Commit and Push | `Cmd+Alt+K` | `Ctrl+Alt+K` |
| Push | `Cmd+Shift+K` | `Ctrl+Shift+K` |
| Update Project | `Cmd+T` | `Ctrl+T` |
| Git Log | `Cmd+9` | `Alt+9` |
| Commit 面板 | `Cmd+0` | `Alt+0` |
| VCS 操作弹窗 | `Ctrl+V` | ``Alt+` `` |
| 分支弹窗 | — | ``Ctrl+Shift+` `` |
| 新建分支 | `Cmd+Alt+N` | `Ctrl+Alt+N` |
| 下一处 / 上一处改动 | `Ctrl+Alt+Shift+↓/↑` | `Ctrl+Alt+Shift+↓/↑` |
| Rollback Lines | `Cmd+Alt+Z` | `Ctrl+Alt+Z` |

## 设置

| 设置项 | 说明 |
|--------|------|
| `intellijGit.maxLogCount` | Git Log 最多加载的提交数（默认 1000）。 |
| `intellijGit.dateFormat` | 提交列表里的日期格式。 |
| `intellijGit.annotate.*` | Blame 注解显示哪些内容：名字、配色、修订号、日期、作者、提交序号，以及空白和代码移动的处理方式。 |
| `intellijGit.lineStatusMarkers` | 编辑器行号旁的改动标记，带 Rollback、Stage、Unstage、Show Diff、Copy。`auto` 表示自带 Git 扩展开着时不显示。 |
| `intellijGit.fileStatusColors` | 资源管理器、编辑器标签和 Quick Open 里按 Git 状态给文件名上色。`auto` 同上。 |

## 从源码构建

```bash
npm install
npm run build        # 开发构建，输出到 dist/
npm test             # 单元测试
npx @vscode/vsce package
```

## 许可证

[MIT](LICENSE)

IntelliJ IDEA 和 Android Studio 是其各自所有者的商标。本项目与 JetBrains、Google 没有关联，也未获得其认可。
