/**
 * The Git settings that the command layer reads (GitVcsApplicationSettings
 * pathToGit, GitVcsSettings fetchTagsMode). extension.ts keeps them in sync
 * with the `intellijGit.*` configuration; this module stays free of the
 * VS Code API so GitService can be used in tests and plain Node.
 */
export type FetchTagsMode = "auto" | "sync" | "always" | "never";

export const gitSettings: { pathToGit: string; fetchTagsMode: FetchTagsMode } = {
  pathToGit: "",
  fetchTagsMode: "auto",
};

/** GitExecutableManager: an empty path means the auto-detected `git` on the PATH. */
export function gitExecutable(): string {
  return gitSettings.pathToGit.trim() || "git";
}

/** GitFetchTagsMode.param: Auto follows the Git config, Sync --prune-tags, Always --tags, Never --no-tags. */
export function fetchTagsArgs(mode: FetchTagsMode = gitSettings.fetchTagsMode): string[] {
  switch (mode) {
    case "sync": return ["--prune-tags"];
    case "always": return ["--tags"];
    case "never": return ["--no-tags"];
    default: return [];
  }
}
