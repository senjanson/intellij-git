import { CommitInfo, GraphColumn } from "../types";

/**
 * Builds the branch topology graph columns for a list of commits.
 * This replicates the IntelliJ-style colored branch lines in the Git Log.
 */
export class GraphBuilder {
  static buildGraph(commits: CommitInfo[]): CommitInfo[] {
    if (commits.length === 0) {
      return commits;
    }

    // Active lanes: each lane tracks a commit hash that "owns" it
    let lanes: (string | null)[] = [];
    let nextColor = 0;
    const laneColors: Map<string, number> = new Map();

    for (const commit of commits) {
      const hash = commit.hash;
      const parents = commit.parents;

      // Find which lane this commit occupies
      let commitLane = lanes.indexOf(hash);

      if (commitLane === -1) {
        // New branch — find an empty lane or allocate a new one
        const emptyLane = lanes.indexOf(null);
        if (emptyLane !== -1) {
          commitLane = emptyLane;
          lanes[commitLane] = hash;
        } else {
          commitLane = lanes.length;
          lanes.push(hash);
        }
        laneColors.set(hash, nextColor++);
      }

      const columns: GraphColumn[] = [];

      // Build columns for each active lane
      for (let i = 0; i < lanes.length; i++) {
        const laneHash = lanes[i];
        const color = laneColors.get(laneHash || "") ?? 0;

        if (i === commitLane) {
          columns.push({
            type: "commit",
            color: laneColors.get(hash) ?? color,
          });
        } else if (laneHash !== null) {
          columns.push({ type: "pass-through", color });
        } else {
          columns.push({ type: "empty", color: 0 });
        }
      }

      // Update lanes for next commit
      if (parents.length === 0) {
        // End of this lane
        lanes[commitLane] = null;
      } else {
        // First parent continues in the same lane
        const firstParent = parents[0]!;
        lanes[commitLane] = firstParent;
        laneColors.set(firstParent, laneColors.get(hash) ?? nextColor++);

        // Additional parents need lanes
        for (let p = 1; p < parents.length; p++) {
          const parentHash = parents[p]!;
          const existingLane = lanes.indexOf(parentHash);
          if (existingLane === -1) {
            // Give merge parent a new lane
            const emptyLane = lanes.indexOf(null);
            let newLane: number;
            if (emptyLane !== -1 && emptyLane > commitLane) {
              newLane = emptyLane;
              lanes[newLane] = parentHash;
            } else {
              newLane = lanes.length;
              lanes.push(parentHash);
            }
            const mergeColor = nextColor++;
            laneColors.set(parentHash, mergeColor);

            // Extend columns to cover the new lane
            while (columns.length < lanes.length) {
              columns.push({
                type: "merge-right",
                color: mergeColor,
              });
            }
          } else {
            // Already tracked, mark merge line
            if (existingLane < columns.length) {
              columns[existingLane] = {
                type: "merge-left",
                color: laneColors.get(parentHash) ?? 0,
              };
            }
          }
        }

        // Check for lanes that converged to the same hash as first parent
        for (let i = 0; i < lanes.length; i++) {
          if (i !== commitLane && lanes[i] === hash) {
            // This lane was also expecting this commit — it merges in
            lanes[i] = null;
            if (i < columns.length) {
              columns[i] = {
                type: "merge-left",
                color: laneColors.get(hash) ?? 0,
              };
            }
          }
        }
      }

      commit.graphColumns = columns;

      // Compact: remove trailing null lanes
      while (lanes.length > 0 && lanes[lanes.length - 1] === null) {
        lanes.pop();
      }
    }

    return commits;
  }
}
