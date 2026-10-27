import { describe, it, expect, beforeEach, afterEach } from "vitest";
import { execFileSync } from "child_process";
import * as fs from "fs";
import * as os from "os";
import * as path from "path";
import { ChangelistManager } from "../git/ChangelistManager";
import { ProjectChangelists } from "../git/ProjectChangelists";

// ChangeListManagerImpl is project-level: the changelists of several Git roots seen as one set.

let base: string;
let a: string;
let b: string;

beforeEach(() => {
  base = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "project-changelists-")));
  a = path.join(base, "a");
  b = path.join(base, "b");
  for (const root of [a, b]) {
    fs.mkdirSync(root);
    execFileSync("git", ["init", "-q"], { cwd: root });
  }
});

afterEach(() => fs.rmSync(base, { recursive: true, force: true }));

const project = () => new ProjectChangelists([
  { prefix: "a", manager: new ChangelistManager(a) },
  { prefix: "b", manager: new ChangelistManager(b) },
]);

describe("ProjectChangelists", () => {
  it("merges changelists by name, prefixes the files and keeps each file in its root's store", () => {
    const view = project();
    view.assignUntracked(["a/x.txt", "b/y.txt"]);
    expect(view.getAll()).toEqual([{ id: "default", name: "Changes", isDefault: true, files: ["a/x.txt", "b/y.txt"] }]);
    const feature = view.create("Feature", "work");
    expect(view.moveFile("b/y.txt", feature.id)).toBe(true);
    // b gets the changelist with the same id; its file is stored by its path in b.
    const inB = new ChangelistManager(b).getAll().find((list) => list.name === "Feature")!;
    expect(inB).toMatchObject({ id: feature.id, files: ["y.txt"], comment: "work" });
    expect(project().ownerOf("b/y.txt")).toBe(feature.id);
    expect(project().getAll().map((list) => [list.name, list.files])).toEqual([["Changes", ["a/x.txt"]], ["Feature", ["b/y.txt"]]]);
  });

  it("keeps view ids unique when two roots use one id for different changelists", () => {
    new ChangelistManager(b).rename("default", "Other");
    const lists = project().getAll();
    expect(lists.map((list) => [list.id, list.name, list.isDefault])).toEqual([["default", "Changes", true], ["default@b", "Other", false]]);
    // Removing the other root's active changelist gives that root the project's active one first.
    expect(project().remove("default@b")).toBe(true);
    const inB = new ChangelistManager(b).getAll();
    expect(inB.map((list) => [list.name, list.isDefault])).toEqual([["Changes", true]]);
  });

  it("maps range assignments and partial membership between view and root ids", () => {
    const view = project();
    view.assignUntracked(["b/f.txt"]);
    const other = view.create("Other");
    view.setRangeAssignments("b/f.txt", [{ list: other.id, vcs: "x", current: "X", occurrence: 1 }]);
    expect(project().rangeAssignments("b/f.txt")).toEqual([{ list: other.id, vcs: "x", current: "X", occurrence: 1 }]);
    expect(project().filesWithRanges()).toEqual(["b/f.txt"]);
    const again = project();
    again.setPartialMembership(new Map([[other.id, ["b/f.txt"]]]));
    expect(again.getAll().find((list) => list.id === other.id)?.partial).toEqual(["b/f.txt"]);
  });
  it("keeps the view ids when the current repository changes (same name, different ids in two roots)", () => {
    new ChangelistManager(a).create("Feature", undefined, "feature-a");
    new ChangelistManager(b).create("Feature", undefined, "feature-b");
    new ChangelistManager(b).setDefault("feature-b");
    const roots = () => [
      { prefix: "a", manager: new ChangelistManager(a) },
      { prefix: "b", manager: new ChangelistManager(b) },
    ];
    const aFirst = new ProjectChangelists(roots()).getAll();
    const bFirst = new ProjectChangelists(roots().reverse()).getAll();
    expect(aFirst.map((list) => [list.id, list.name])).toEqual([["default", "Changes"], ["feature-a", "Feature"]]);
    expect(bFirst.map((list) => [list.id, list.name])).toEqual(aFirst.map((list) => [list.id, list.name]));
    // The active changelist is still the current repository's.
    expect(aFirst.find((list) => list.isDefault)?.name).toBe("Changes");
    expect(bFirst.find((list) => list.isDefault)?.name).toBe("Feature");
    // A change through the view id reaches b's own "Feature" whichever repository is current.
    const view = new ProjectChangelists(roots().reverse());
    view.assignUntracked(["b/y.txt"]);
    expect(view.moveFile("b/y.txt", "feature-a")).toBe(true);
    expect(new ChangelistManager(b).getAll().find((list) => list.id === "feature-b")?.files).toEqual(["y.txt"]);
    expect(new ProjectChangelists(roots()).ownerOf("b/y.txt")).toBe("feature-a");
  });
});
