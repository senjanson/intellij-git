import type { CommitInfo } from "../types";

/**
 * FileHistoryBuilder: the graph of a file history links commits of the
 * history only. `walk` maps the commits of a wider walk (Git's parent
 * rewriting over every name the file had) to their parents; each history
 * commit gets the nearest ancestors that belong to the history. A commit the
 * walk does not know keeps the history commits among its own parents.
 */
export function rewriteHistoryParents(commits: CommitInfo[], walk: Map<string, string[]>): void {
  const inHistory = new Set(commits.map((commit) => commit.hash));
  const resolved = new Map<string, string[]>();
  const unique = (values: string[]) => [...new Set(values)];
  // Iterative depth-first resolution: chains of commits outside the history can be long.
  const resolve = (start: string): string[] => {
    if (inHistory.has(start)) return [start];
    const stack: Array<{ hash: string; expanded: boolean }> = [{ hash: start, expanded: false }];
    while (stack.length > 0) {
      const top = stack[stack.length - 1];
      if (resolved.has(top.hash)) {
        stack.pop();
        continue;
      }
      const parents = walk.get(top.hash) ?? [];
      if (!top.expanded) {
        top.expanded = true;
        for (const parent of parents) {
          if (!inHistory.has(parent) && !resolved.has(parent)) stack.push({ hash: parent, expanded: false });
        }
        continue;
      }
      stack.pop();
      resolved.set(top.hash, unique(parents.flatMap((parent) =>
        inHistory.has(parent) ? [parent] : resolved.get(parent) ?? [])));
    }
    return resolved.get(start) ?? [];
  };
  for (const commit of commits) {
    const parents = walk.get(commit.hash) ?? commit.parents.filter((parent) => inHistory.has(parent));
    commit.parents = unique(parents.flatMap(resolve)).filter((parent) => parent !== commit.hash);
  }
}
