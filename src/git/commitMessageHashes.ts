import * as path from "path";

/**
 * The commits a webview message names: a log of several roots runs a commit's action in the
 * commit's repository (VcsLogUtil.getRoot), so the extension and the webview look them up the same
 * way. The git-log webview keeps its own copy (`messageCommitHashes` in webview/git-log/index.tsx:
 * its bundle and tests load no other module for it); d20Compare.test checks that both agree.
 *
 * Keys holding a commit; a revision expression ("<hash>^", "<hash>~2") names its hash. An
 * interactive rebase names its entries' commits, a diff of several files its sides', and a full
 * hash given as a name (Checkout Revision, Rebase onto a commit) that commit.
 */
export const COMMIT_MESSAGE_KEYS = [
  "hash", "hashes", "hash1", "hash2", "targetHash", "upToHash", "from", "commit", "revision", "ref", "leftRef", "rightRef", "onto",
] as const;

export function messageCommitHashes(message: object): string[] {
  const record = message as Record<string, unknown>;
  const values: unknown[] = [];
  for (const key of COMMIT_MESSAGE_KEYS) {
    const value = record[key];
    values.push(...(Array.isArray(value) ? value : [value]));
  }
  if (Array.isArray(record.entries)) for (const entry of record.entries) values.push((entry as { hash?: unknown } | null)?.hash);
  if (Array.isArray(record.diffs)) {
    for (const diff of record.diffs) values.push((diff as { leftRef?: unknown } | null)?.leftRef, (diff as { rightRef?: unknown } | null)?.rightRef);
  }
  if (typeof record.name === "string" && /^(?:[0-9a-f]{40}|[0-9a-f]{64})$/i.test(record.name)) values.push(record.name);
  const hashes = values.flatMap((value) => {
    if (typeof value !== "string") return [];
    const match = /^([0-9a-f]{7,64})(?:[~^][0-9]*)*$/i.exec(value);
    return match ? [match[1].toLowerCase()] : [];
  });
  return [...new Set(hashes)];
}

/**
 * Whether the repository has a commit whose hash starts with `hash`: an object lookup only
 * (`rev-parse --disambiguate`), so that a branch or tag named like a hash ("deadbeef") is not
 * taken for a commit of every repository that has the branch.
 */
export async function hasCommitObject(service: { git(args: string[]): Promise<string> }, hash: string): Promise<boolean> {
  const candidates = (await Promise.resolve().then(() => service.git(["rev-parse", `--disambiguate=${hash}`])).catch(() => ""))
    .split("\n").map((line) => line.trim()).filter((line) => /^[0-9a-f]{40,64}$/.test(line));
  for (const candidate of candidates) {
    if (!/^[0-9a-f]{40,64}$/.test(candidate)) continue;
    if ((await Promise.resolve().then(() => service.git(["cat-file", "-t", candidate])).catch(() => "")).trim() === "commit") return true;
  }
  return false;
}

/** A message naming a repository that the log (or Compare panel) does not show. */
export function notOfThisLog(root: string): string {
  return `Cannot run the action: ${root} is not a repository of this view. Refresh it and try again.`;
}

/**
 * A message naming a commit of several repositories (or commits of different ones) without the
 * repository meant: refused, not guessed. `hash`: the commit of several, if one is.
 */
export function ambiguousCommit(hash: string | undefined, roots: string[]): string {
  const names = roots.map((root) => path.basename(root)).sort().join(", ");
  const what = hash ? `commit ${hash.slice(0, 8)} is` : "the commits are";
  return `Cannot run the action: ${what} in several repositories (${names}) and the repository was not specified. Select the commit's row and try again.`;
}
