import { CommitInfo, GraphColumn } from "../types";

const MAX_COLORS = 8;
type LaneState = { hash: string | null; color: number | null };

/**
 * Builds IntelliJ-style commit graph topology.
 * Each commit gets a set of graph columns showing branch lines.
 */
export class GraphBuilder {
  static buildGraph(commits: CommitInfo[]): CommitInfo[] {
    if (commits.length === 0) {
      return commits;
    }

    // Active lanes: each lane tracks a commit hash we're expecting to see
    let lanes: LaneState[] = [];
    let nextColor = 0;
    const laneColors = new Map<string, number>();

    for (const commit of commits) {
      const hash = commit.hash;
      const parents = commit.parents;

      // Find this commit's lane
      let commitLane = lanes.findIndex((lane) => lane.hash === hash);
      if (commitLane === -1) {
        // New branch - assign to first empty lane or append
        const emptyLane = lanes.findIndex((lane) => lane.hash === null);
        commitLane = emptyLane !== -1 ? emptyLane : lanes.length;
        const color =
          laneColors.get(hash) ?? (() => {
            const assigned = nextColor % MAX_COLORS;
            nextColor++;
            laneColors.set(hash, assigned);
            return assigned;
          })();
        if (commitLane >= lanes.length) {
          lanes.push({ hash, color });
        } else {
          lanes[commitLane] = { hash, color };
        }
      }

      const commitColor =
        lanes[commitLane].color ??
        laneColors.get(hash) ??
        (() => {
          const assigned = nextColor % MAX_COLORS;
          nextColor++;
          laneColors.set(hash, assigned);
          lanes[commitLane].color = assigned;
          return assigned;
        })();
      laneColors.set(hash, commitColor);
      lanes[commitLane].color = commitColor;

      // Find all other lanes also pointing to this commit (fork convergence)
      const convergingLanes: number[] = [];
      for (let i = 0; i < lanes.length; i++) {
        if (i !== commitLane && lanes[i].hash === hash) {
          convergingLanes.push(i);
        }
      }

      // Build columns for this row
      const columns: GraphColumn[] = [];
      for (let col = 0; col < lanes.length; col++) {
        if (col === commitLane) {
          columns.push({ type: "commit", color: commitColor });
        } else if (convergingLanes.includes(col)) {
          // Another lane converges to this commit (branch fork point)
          const convergingColor = lanes[col].color ?? commitColor;
          columns.push({
            type: col < commitLane ? "merge-right" : "merge-left",
            color: convergingColor,
          });
          lanes[col] = { hash: null, color: null };
        } else if (lanes[col].hash !== null) {
          columns.push({
            type: "pass-through",
            color: lanes[col].color ?? 0,
          });
        } else {
          columns.push({ type: "empty", color: 0 });
        }
      }

      // Update lanes for parents
      if (parents.length === 0) {
        // Root commit - close this lane
        lanes[commitLane] = { hash: null, color: null };
      } else {
        // First parent takes over the same lane
        const firstParent = parents[0];
        lanes[commitLane] = { hash: firstParent, color: commitColor };
        laneColors.set(firstParent, commitColor);

        // Additional parents (merge) open new lanes
        for (let p = 1; p < parents.length; p++) {
          const parentHash = parents[p];
          const existingLane = lanes.findIndex((lane) => lane.hash === parentHash);
          if (existingLane === -1) {
            // New lane for this parent
            const emptyLane = lanes.findIndex((lane) => lane.hash === null);
            const targetLane = emptyLane !== -1 ? emptyLane : lanes.length;
            let parentColor = laneColors.get(parentHash);
            if (parentColor == null) {
              parentColor = nextColor % MAX_COLORS;
              nextColor++;
              laneColors.set(parentHash, parentColor);
            }
            if (targetLane >= lanes.length) {
              lanes.push({ hash: parentHash, color: parentColor });
            } else {
              lanes[targetLane] = { hash: parentHash, color: parentColor };
            }
            const forkType =
              targetLane < commitLane ? "fork-left" : "fork-right";
            // Extend columns if needed
            while (columns.length <= targetLane) {
              columns.push({ type: "empty", color: 0 });
            }
            columns[targetLane] = { type: forkType, color: parentColor };
            // Fill intermediate columns (octopus merge connector lines)
            const minCol = Math.min(commitLane, targetLane) + 1;
            const maxCol = Math.max(commitLane, targetLane);
            for (let c = minCol; c < maxCol; c++) {
              if (
                columns[c].type === "empty" ||
                columns[c].type === "pass-through"
              ) {
                // Don't overwrite existing meaningful columns
                if (columns[c].type === "empty") {
                  columns[c] = { type: forkType, color: parentColor };
                }
              }
            }
          } else {
            // Parent already has a lane - mark as merge
            const parentColor = lanes[existingLane].color ?? commitColor;
            const mergeType =
              existingLane < commitLane ? "merge-right" : "merge-left";
            if (existingLane < columns.length) {
              columns[existingLane] = { type: mergeType, color: parentColor };
            }
          }
        }
      }

      // Collapse trailing empty lanes
      while (lanes.length > 0 && lanes[lanes.length - 1].hash === null) {
        lanes.pop();
      }

      commit.graphColumns = columns;
      commit.graphLane = commitLane;
      commit.graphColor = commitColor;
    }

    return commits;
  }
}
