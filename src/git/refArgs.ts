/**
 * I5: refs, branch and tag names and typed revisions given to Git as positional arguments.
 *
 * Git reads every argument that starts with "-" as an option. Ref names come from remotes too
 * (a fetched tag can be named `--output=<file>`, and `git log <tag>` then writes that file), so
 * such a name must never reach Git where an option can stand.
 *
 * `--end-of-options` does not cover it: Git has it only since 2.24 (GitVersion.MIN is 2.17), and
 * even git 2.39 reads `git checkout --end-of-options x --` as two references, rejects it in `git
 * reset` and in `git blame`. So:
 *  - a revision (log, diff, show, checkout, reset, blame, cherry-pick, ls-tree…) that starts with
 *    "-" is rewritten to the full name of the ref it names (`refs/tags/--output=…`), looked up in
 *    Git's own order (refs.c ref_rev_parse_rules); Git resolves it to the same object and no
 *    full ref name starts with "-". GitService.safeRev / safeRevs.
 *  - names of commands whose `--` only ends the options (parse-options commands: branch, tag,
 *    push, fetch, merge, rebase, worktree, remote, clone, init) come after a `--`.
 *  - paths come after `--`.
 */

/** An argument Git would read as an option. */
export function isOptionLike(argument: string): boolean {
  return argument.startsWith("-");
}

/**
 * refs.c ref_rev_parse_rules for a short name, in Git's order (the first rule, the name itself
 * as a file in the Git directory, only matches pseudo-refs such as HEAD, which never start with "-").
 */
export function refCandidates(name: string): string[] {
  return [`refs/${name}`, `refs/tags/${name}`, `refs/heads/${name}`, `refs/remotes/${name}`, `refs/remotes/${name}/HEAD`];
}

/**
 * The ref name a revision expression starts with, and the rest (`~2`, `^{commit}`, `..main`,
 * `:path`, `@{upstream}`). A ref name contains none of `..`, `~`, `^`, `:` or `@{` (git
 * check-ref-format), so the name ends at the first of them.
 */
export function splitRevision(revision: string): { ref: string; rest: string } {
  const match = /\.\.|[~^:]|@\{/.exec(revision);
  const end = match ? match.index : revision.length;
  return { ref: revision.slice(0, end), rest: revision.slice(end) };
}

/** Git's message for a revision that names nothing. */
export function badRevision(revision: string): Error {
  return new Error(`fatal: bad revision '${revision}'`);
}

/**
 * A value Git takes as a positional argument where it has no way to end its options (`git config
 * <key> <value>`, `git stash branch <name>`, a local branch to `git checkout`): one that starts
 * with "-" is refused, as Git refuses such branch and tag names (strbuf_check_branch_ref).
 */
export function nonOption(value: string, what: string): string {
  if (isOptionLike(value)) throw new Error(`fatal: '${value}' is not a valid ${what}`);
  return value;
}
