import { execFile, execFileSync } from "child_process";
import * as fs from "fs";
import * as os from "os";
import * as path from "path";
import { gitExecutable } from "./GitSettings";

/**
 * The Git root (IntelliJ's VCS root) that `directory` belongs to, or
 * undefined outside a repository. A workspace folder can lie below the root:
 * Git reports status paths relative to the root, so every command, pathspec
 * and file path has to start there.
 *
 * Git prints the root with symbolic links resolved; the result keeps the
 * spelling of `directory` (e.g. /tmp rather than /private/tmp) so editor URIs
 * stay relative to it.
 */
export function findRepositoryRoot(directory: string): string | undefined {
  let topLevel: string;
  try {
    topLevel = execFileSync(gitExecutable(), ["rev-parse", "--show-toplevel"], {
      cwd: directory,
      encoding: "utf8",
      stdio: ["ignore", "pipe", "ignore"],
      env: { ...process.env, GIT_OPTIONAL_LOCKS: "0" },
    }).replace(/\r?\n$/, "");
  } catch {
    return undefined;
  }
  if (!topLevel) return undefined;
  const root = path.resolve(topLevel);
  try {
    const depth = path.relative(root, fs.realpathSync(directory));
    if (depth.startsWith("..") || path.isAbsolute(depth)) return root;
    const spelled = depth ? path.resolve(directory, ...depth.split(path.sep).map(() => "..")) : path.resolve(directory);
    return fs.realpathSync(spelled) === fs.realpathSync(root) ? spelled : root;
  } catch {
    return root;
  }
}

/**
 * ChangeListManager.isIgnoredFile for a directory of the repository `root`
 * (`git check-ignore`; a tracked path, such as a submodule, is never ignored).
 * Undefined when Git cannot tell (a broken config): no answer, not "not ignored".
 */
export function isIgnoredInRepository(root: string, directory: string): Promise<boolean | undefined> {
  const relative = path.relative(root, directory).split(path.sep).join("/");
  return new Promise((resolve) => {
    // "./": a directory named like pathspec magic (":ref") is still the directory.
    execFile(gitExecutable(), ["check-ignore", "-q", "--", `./${relative}`], {
      cwd: root,
      env: { ...process.env, GIT_OPTIONAL_LOCKS: "0" },
    }, (error) => {
      const code = error ? (error as { code?: unknown }).code : 0;
      resolve(code === 0 ? true : code === 1 ? false : undefined);
    });
  });
}

/** A `git config` query of `root`: its exit code (1: the key is not set) and output. */
function readGitConfig(root: string, args: string[]): Promise<{ code: unknown; stdout: string }> {
  return new Promise((resolve) => {
    execFile(gitExecutable(), ["config", ...args], {
      cwd: root,
      env: { ...process.env, GIT_OPTIONAL_LOCKS: "0" },
    }, (error, stdout) => resolve({ code: error ? (error as { code?: unknown }).code : 0, stdout: String(stdout ?? "") }));
  });
}

/** An include.path / includeIf.<condition>.path value: relative to the file holding it, `~/` the home. */
function includedConfigFile(holder: string, value: string): string {
  if (value === "~" || value.startsWith("~/")) return path.join(os.homedir(), value.slice(1));
  return path.resolve(path.dirname(holder), value);
}

/**
 * The files outside the working tree that decide what `root` ignores: every config file Git
 * reads (system, global), every file a config includes (empty or not created yet too; any of
 * them can set core.excludesFile), the global config files that may still be created, and the
 * excludes file in effect (core.excludesFile, by default $XDG_CONFIG_HOME/git/ignore).
 * When Git cannot read the config, `complete` is false and `files` holds the files known
 * without Git (the global config files, the default excludes file): the list is partial.
 */
export async function ignoreRuleFiles(root: string): Promise<{ files: string[]; complete: boolean }> {
  const xdg = process.env.XDG_CONFIG_HOME || path.join(os.homedir(), ".config");
  const files = new Set<string>();
  const globalConfig = process.env.GIT_CONFIG_GLOBAL;
  if (globalConfig) files.add(path.resolve(root, globalConfig));
  else files.add(path.join(os.homedir(), ".gitconfig")).add(path.join(xdg, "git", "config"));
  const result = (complete: boolean) => {
    files.delete(path.resolve(os.devNull));
    return { files: [...files].sort(), complete };
  };
  const list = await readGitConfig(root, ["--list", "--show-origin", "-z"]);
  if (list.code !== 0) {
    files.add(path.join(xdg, "git", "ignore"));
    return result(false);
  }
  // Records "file:<origin>\0<key>\n<value>\0" (no "\n<value>" for a key without a value).
  const records = list.stdout.split("\0");
  for (let index = 0; index + 1 < records.length; index += 2) {
    if (!records[index].startsWith("file:")) continue;
    const origin = path.resolve(root, records[index].slice("file:".length));
    files.add(origin);
    const [key, ...value] = records[index + 1].split("\n");
    if (/^include(?:if\..*)?\.path$/i.test(key) && value.length > 0 && value.join("\n")) {
      files.add(includedConfigFile(origin, value.join("\n")));
    }
  }
  const excludes = await readGitConfig(root, ["--path", "--get", "core.excludesFile"]);
  const excludesFile = excludes.code === 0 ? excludes.stdout.replace(/\r?\n$/, "") : "";
  files.add(excludesFile ? path.resolve(root, excludesFile) : path.join(xdg, "git", "ignore"));
  return result(excludes.code === 0 || excludes.code === 1);
}

/**
 * The extension's own store (changelists, shelves, saved filters) inside the
 * Git directory, or undefined outside a repository: nothing may create a
 * `.git` directory in a folder Git does not manage.
 */
export function resolveExtensionStoreDir(root: string): string | undefined {
  let gitDir: string;
  try {
    gitDir = resolveGitDir(root);
  } catch {
    return undefined;
  }
  try {
    return fs.statSync(gitDir).isDirectory() ? path.join(gitDir, "intellij-git") : undefined;
  } catch {
    return undefined;
  }
}

/**
 * Resolve the repository-specific git directory.
 *
 * Normal repositories use a `.git` directory, while linked worktrees and
 * submodules use a `.git` text file containing `gitdir: <path>`.
 */
export function resolveGitDir(workspaceRoot: string): string {
  const dotGitPath = path.join(workspaceRoot, ".git");
  if (!fs.existsSync(dotGitPath)) {
    return dotGitPath;
  }

  const stat = fs.statSync(dotGitPath);
  if (stat.isDirectory()) {
    return dotGitPath;
  }
  if (!stat.isFile()) {
    throw new Error(`Unsupported .git entry at ${dotGitPath}`);
  }

  const content = fs.readFileSync(dotGitPath, "utf-8").replace(/\r?\n$/, "");
  const match = content.match(/^gitdir: (.+)$/i);
  if (!match) {
    throw new Error(`Invalid .git file at ${dotGitPath}`);
  }
  return path.resolve(path.dirname(dotGitPath), match[1]);
}

/** Resolve the shared git directory used for refs and info/exclude. */
export function resolveGitCommonDir(workspaceRoot: string): string {
  const gitDir = resolveGitDir(workspaceRoot);
  const commonDirPath = path.join(gitDir, "commondir");
  if (!fs.existsSync(commonDirPath)) {
    return gitDir;
  }

  const commonDir = fs.readFileSync(commonDirPath, "utf-8").replace(/\r?\n$/, "");
  return commonDir ? path.resolve(gitDir, commonDir) : gitDir;
}

/**
 * Registry vcs.root.detector.ignore.pattern (`[.].*|vendor`): directories never
 * scanned for roots. node_modules is excluded from IntelliJ's project model, which
 * VcsRootScanner.visitDirsRecursivelyWithoutExcluded skips too.
 */
const ROOT_SCAN_IGNORED = /^(?:[.].*|vendor|node_modules)$/;

/** GitRootChecker.isRoot: a `.git` directory with HEAD, or a `.git` file of a worktree/submodule. */
export function isGitRootDirectory(directory: string): boolean {
  const dotGit = path.join(directory, ".git");
  try {
    const stat = fs.statSync(dotGit);
    if (stat.isDirectory()) return fs.existsSync(path.join(dotGit, "HEAD"));
    return stat.isFile() && /^gitdir: .+/i.test(fs.readFileSync(dotGit, "utf8"));
  } catch {
    return false;
  }
}

/**
 * VcsRootDetectorImpl.scanForRootsInsideDir: every Git root at or below
 * `directory` (nested repositories and submodules included), without following
 * symbolic links. `maxDirectories` bounds the walk of very large trees.
 */
export async function scanRepositoryRoots(directory: string, maxDirectories = 100_000): Promise<string[]> {
  const roots: string[] = [];
  const queue = [directory];
  let visited = 0;
  while (queue.length > 0 && visited < maxDirectories) {
    const current = queue.shift()!;
    visited++;
    let entries: fs.Dirent[];
    try {
      entries = await fs.promises.readdir(current, { withFileTypes: true });
    } catch {
      continue;
    }
    if (entries.some((entry) => entry.name === ".git") && isGitRootDirectory(current)) roots.push(current);
    for (const entry of entries) {
      if (entry.isDirectory() && !ROOT_SCAN_IGNORED.test(entry.name)) queue.push(path.join(current, entry.name));
    }
  }
  return roots;
}

/**
 * The deepest Git root that holds `filePath` below `stopDirectory` (a
 * workspace folder), the way IntelliJ maps a file to the innermost VCS root:
 * a file of a nested repository or submodule belongs to it, not to the outer
 * repository. Undefined when no root lies between the file and the folder.
 * `unregistered` are repositories found on disk that are no VCS roots.
 */
export function innermostRepositoryRoot(
  filePath: string,
  stopDirectory: string,
  unregistered: ReadonlySet<string> = new Set(),
): string | undefined {
  const relative = path.relative(stopDirectory, filePath);
  if (relative.startsWith("..") || path.isAbsolute(relative)) return undefined;
  const parts = relative ? relative.split(path.sep) : [];
  // Directories of the path below the folder, deepest first (the file itself may be one).
  for (let depth = parts.length; depth >= 0; depth--) {
    const segments = parts.slice(0, depth);
    if (segments.some((segment) => ROOT_SCAN_IGNORED.test(segment))) continue;
    const candidate = depth === 0 ? stopDirectory : path.join(stopDirectory, ...segments);
    // A repository that is no VCS root (ignored by the repository above it) leaves its files to that one.
    if (unregistered.has(candidate)) continue;
    if (isGitRootDirectory(candidate)) return candidate;
  }
  return undefined;
}
