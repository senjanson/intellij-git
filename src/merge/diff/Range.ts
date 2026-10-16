import { check } from "./DiffConfig";

/** com.intellij.diff.util.Range: half-open intervals [start, end). */
export class Range {
  constructor(readonly start1: number, readonly end1: number, readonly start2: number, readonly end2: number) {
    check(start1 <= end1 && start2 <= end2, `[${start1}, ${end1}, ${start2}, ${end2}]`);
  }

  get isEmpty(): boolean {
    return this.start1 === this.end1 && this.start2 === this.end2;
  }

  equals(other: unknown): boolean {
    return other instanceof Range &&
      this.start1 === other.start1 && this.end1 === other.end1 &&
      this.start2 === other.start2 && this.end2 === other.end2;
  }

  toString(): string {
    return `[${this.start1}, ${this.end1}) - [${this.start2}, ${this.end2})`;
  }
}

/** com.intellij.diff.util.MergeRange */
export class MergeRange {
  constructor(
    readonly start1: number,
    readonly end1: number,
    readonly start2: number,
    readonly end2: number,
    readonly start3: number,
    readonly end3: number,
  ) {}

  get isEmpty(): boolean {
    return this.start1 === this.end1 && this.start2 === this.end2 && this.start3 === this.end3;
  }

  equals(other: unknown): boolean {
    return other instanceof MergeRange &&
      this.start1 === other.start1 && this.end1 === other.end1 &&
      this.start2 === other.start2 && this.end2 === other.end2 &&
      this.start3 === other.start3 && this.end3 === other.end3;
  }

  toString(): string {
    return `[${this.start1}, ${this.end1}) - [${this.start2}, ${this.end2}) - [${this.start3}, ${this.end3})`;
  }
}

/** com.intellij.diff.util.Side */
export type Side = "LEFT" | "RIGHT";

/** com.intellij.diff.util.ThreeSide (index order LEFT, BASE, RIGHT). */
export type ThreeSide = "LEFT" | "BASE" | "RIGHT";

export const THREE_SIDES: readonly ThreeSide[] = ["LEFT", "BASE", "RIGHT"];

/** Side.fromLeft */
export function sideFromLeft(isLeft: boolean): Side {
  return isLeft ? "LEFT" : "RIGHT";
}

/** Side.select */
export function selectSide<T>(side: Side, left: T, right: T): T {
  return side === "LEFT" ? left : right;
}

/** Side.other */
export function otherSide(side: Side): Side {
  return side === "LEFT" ? "RIGHT" : "LEFT";
}

/** ThreeSide.select */
export function selectThreeSide<T>(side: ThreeSide, left: T, base: T, right: T): T {
  return side === "LEFT" ? left : side === "BASE" ? base : right;
}

/** ThreeSide.index */
export function threeSideIndex(side: ThreeSide): 0 | 1 | 2 {
  return side === "LEFT" ? 0 : side === "BASE" ? 1 : 2;
}
