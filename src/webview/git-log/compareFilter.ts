import type { CommitInfo } from "../shared/types";

/** The filters of one Compare pane (GitCompareBranchesUi's MainVcsLogUi), unit tested. */
export interface ComparePaneFilter {
  text: string;
  regex: boolean;
  matchCase: boolean;
  users: string[];
  dateFrom?: number;
  dateTo?: number;
  topological: boolean;
  noMerges: boolean;
}

/** Topological order by commit date (PermanentGraph.SortType.Normal, `git log --date-order`). */
export function sortByCommitDate(commits: CommitInfo[]): CommitInfo[] {
  const byHash = new Map(commits.map((commit) => [commit.hash, commit]));
  const pendingChildren = new Map<string, number>();
  for (const commit of commits) {
    for (const parent of commit.parents) if (byHash.has(parent)) pendingChildren.set(parent, (pendingChildren.get(parent) ?? 0) + 1);
  }
  const ready = commits.filter((commit) => !pendingChildren.get(commit.hash));
  const result: CommitInfo[] = [];
  while (ready.length > 0) {
    let best = 0;
    for (let i = 1; i < ready.length; i++) if (ready[i].commitTimestamp > ready[best].commitTimestamp) best = i;
    const [commit] = ready.splice(best, 1);
    result.push(commit);
    for (const parent of commit.parents) {
      if (!byHash.has(parent)) continue;
      const left = (pendingChildren.get(parent) ?? 0) - 1;
      pendingChildren.set(parent, left);
      if (left === 0) ready.push(byHash.get(parent)!);
    }
  }
  return result.length === commits.length ? result : commits;
}

/** VcsLogClassicFilterUi on the pane's commits: text (regex / match case), User, Date, No Merges; then the Sort. */
export function filterComparePaneCommits(commits: CommitInfo[], pane: ComparePaneFilter, isMe: (commit: CommitInfo) => boolean): CommitInfo[] {
  let matcher: (value: string) => boolean = () => true;
  if (pane.text) {
    if (pane.regex) {
      let pattern: RegExp | null = null;
      try {
        pattern = new RegExp(pane.text, pane.matchCase ? "" : "i");
      } catch {
        pattern = null;
      }
      matcher = (value) => !!pattern && pattern.test(value);
    } else {
      const query = pane.matchCase ? pane.text : pane.text.toLowerCase();
      matcher = (value) => (pane.matchCase ? value : value.toLowerCase()).includes(query);
    }
  }
  const matchesUser = (commit: CommitInfo) => pane.users.length === 0 || pane.users.some((value) => value === "me"
    ? isMe(commit)
    : commit.authorName.toLowerCase().includes(value.toLowerCase()) || commit.authorEmail.toLowerCase().includes(value.toLowerCase()));
  const filtered = commits.filter((commit) => {
    const matchesText = !pane.text || commit.hash.startsWith(pane.text.toLowerCase()) || matcher(commit.subject) || matcher(commit.body ?? "");
    const inDates = (pane.dateFrom === undefined || commit.authorTimestamp >= pane.dateFrom) && (pane.dateTo === undefined || commit.authorTimestamp <= pane.dateTo);
    return matchesText && matchesUser(commit) && inDates && (!pane.noMerges || commit.parents.length <= 1);
  });
  return pane.topological ? filtered : sortByCommitDate(filtered);
}

