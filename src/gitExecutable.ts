import * as vscode from "vscode";
import { execFile } from "child_process";
import { gitExecutable, gitSettings, type FetchTagsMode } from "./git/GitSettings";

type VersionRunner = () => Promise<string>;

/** The directory `git version` runs in: the project's (GitExecutableFileTester.testExecutable). */
const workingDirectory = () => vscode.workspace.workspaceFolders?.[0]?.uri.fsPath ?? process.cwd();

/** GitExecutableFileTester: `git -c core.quotepath=false -c log.showSignature=false version` (GitLineHandler). */
const VERSION_ARGS = ["-c", "core.quotepath=false", "-c", "log.showSignature=false", "version"];

const runGitVersion: VersionRunner = () =>
  new Promise((resolve, reject) => {
    execFile(gitExecutable(), VERSION_ARGS, { cwd: workingDirectory(), env: { ...process.env, GIT_TERMINAL_PROMPT: "0" } }, (error, stdout, stderr) => {
      if (error) reject(Object.assign(error, { stderr, stdout }));
      else resolve(stdout);
    });
  });

/** GitVersion.MIN */
const MIN_VERSION = process.platform === "win32" ? [2, 19, 2] : [2, 17, 0];

/** errno texts of the process start failures IntelliJ reports as "Cannot run program … Exec failed, error: N (…)". */
const START_ERRORS: Record<string, [number, string]> = {
  EACCES: [13, "Permission denied"],
  ENOTDIR: [20, "Not a directory"],
  ENOEXEC: [8, "Exec format error"],
  ELOOP: [62, "Too many levels of symbolic links"],
  ENAMETOOLONG: [63, "File name too long"],
};

/** A problem of the configured Git: the notification title, its text and whether it offers "Configure…". */
export interface GitExecutableProblem {
  title: string;
  description?: string;
  configure: boolean;
}

/**
 * GitExecutableManager.identifyVersion + GitExecutableProblemHandlers (Mac / Default) for a
 * failed `git --version`: the default `git` missing from the PATH is GitNotInstalledException,
 * every other failure is "Git is not installed" with getPrettyErrorMessage of its cause.
 */
export function gitExecutableProblem(error: any, executable: string, platform: NodeJS.Platform = process.platform, cwd = ""): GitExecutableProblem {
  const mac = platform === "darwin";
  const stderr = String(error?.stderr ?? "");
  // executable.error.git.not.installed
  const notInstalled = "Git is not installed";
  if (/xcodebuild -license|Xcode license/i.test(stderr)) {
    // MacExecutableProblemHandler.showXCodeLicenseError
    return { title: "Accept XCode/iOS License to Run Git", description: "Run “sudo xcodebuild -license” and retry (admin rights required)", configure: true };
  }
  let description: string;
  if (error?.code === "ENOENT") {
    if (executable === "git") {
      // GitNotInstalledException: Mac shows git.executable.validation.error.start.title with the
      // exception text; DefaultExecutableProblemHandler adds executable.error.git.not.installed.hint.
      return mac
        ? { title: "Cannot Run Git", description: notInstalled, configure: false }
        : { title: notInstalled, description: "Install Git and add it to the PATH.", configure: true };
    }
    // NoSuchFileException of a configured path: git.executable.error.file.not.found
    description = `No such file: ${executable}`;
  } else if (typeof error?.code === "string" && START_ERRORS[error.code]) {
    // git.executable.unknown.error.message with the JBR process launcher's text.
    const [errno, text] = START_ERRORS[error.code];
    description = `Failed to start Git process: Cannot run program "${executable}"${cwd ? ` (in directory "${cwd}")` : ""}: Exec failed, error: ${errno} (${text})`;
  } else if (error?.versionOutput !== undefined) {
    // GitVersion.parse
    const output = String(error.versionOutput).trim();
    description = output ? `Unsupported format of git --version output: ${output}` : `Empty git --version output: ${output}`;
  } else {
    // GitCommandResult.getOutputOrThrow: the error output of `git version`.
    description = (stderr || String(error?.stdout ?? "") || error?.message || String(error)).trim();
  }
  return { title: notInstalled, description, configure: !mac };
}

/**
 * GitExecutableManager.testGitExecutableVersionValid and the GitExecutableProblemHandlers:
 * a Git that cannot run, or is older than GitVersion.MIN, is reported once instead of every
 * view failing (or offering to create a repository) on its own. Returns the reported text.
 */
export async function checkGitExecutable(
  run: VersionRunner = runGitVersion,
  executable: string = gitExecutable(),
  platform: NodeJS.Platform = process.platform,
): Promise<string | undefined> {
  let output: string;
  let problem: GitExecutableProblem | undefined;
  try {
    output = await run();
    const match = /(\d+)\.(\d+)(?:\.(\d+))?/.exec(output);
    if (!match) {
      problem = gitExecutableProblem({ versionOutput: output }, executable, platform);
    } else {
      const version = [Number(match[1]), Number(match[2]), Number(match[3] ?? 0)];
      const older = version.findIndex((part, i) => part !== MIN_VERSION[i]);
      if (older >= 0 && version[older] < MIN_VERSION[older]) {
        // git.executable.validation.error.version.title / .message
        problem = { title: `Unsupported Git Version ${version.join(".")}`, description: `At least ${MIN_VERSION.join(".")} is required`, configure: true };
      }
    }
  } catch (error: any) {
    problem = gitExecutableProblem(error, executable, platform, run === runGitVersion ? workingDirectory() : "");
  }
  if (!problem) return undefined;
  const message = problem.description ? `${problem.title}. ${problem.description}` : problem.title;
  // ErrorNotifier.FixOption.Configure: CommonBundle action.text.configure.ellipsis.
  const actions = problem.configure ? ["Configure…"] : [];
  void Promise.resolve(vscode.window.showErrorMessage(message, ...actions)).then((choice) => {
    if (choice === "Configure…") void vscode.commands.executeCommand("workbench.action.openSettings", "intellijGit.pathToGit");
  });
  return message;
}

const FETCH_TAGS_MODES: FetchTagsMode[] = ["auto", "sync", "always", "never"];

/** Reads `intellijGit.pathToGit` / `intellijGit.fetchTagsMode` into the command layer's settings. */
export function readGitSettings(configuration: Pick<vscode.WorkspaceConfiguration, "get"> = vscode.workspace.getConfiguration("intellijGit")): void {
  const pathToGit = configuration.get<string>("pathToGit", "");
  gitSettings.pathToGit = typeof pathToGit === "string" ? pathToGit : "";
  const mode = configuration.get<string>("fetchTagsMode", "auto") as FetchTagsMode;
  gitSettings.fetchTagsMode = FETCH_TAGS_MODES.includes(mode) ? mode : "auto";
}

/**
 * GitVcsPanel's "Path to Git executable" and "Fetch tags": applied to the
 * next command; a changed path is validated like the settings' Test button.
 */
export function watchGitSettings(): vscode.Disposable {
  readGitSettings();
  return vscode.workspace.onDidChangeConfiguration?.((event) => {
    if (!event.affectsConfiguration("intellijGit.pathToGit") && !event.affectsConfiguration("intellijGit.fetchTagsMode")) return;
    readGitSettings();
    if (event.affectsConfiguration("intellijGit.pathToGit")) void checkGitExecutable();
  }) ?? { dispose: () => undefined };
}
