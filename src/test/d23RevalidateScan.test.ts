import { describe, expect, it } from "vitest";
import * as fs from "node:fs";
import * as path from "node:path";
import * as ts from "typescript";

// D23 I3 source scan: "after the LAST await before a write, the state the write depends on is
// checked again". The earlier rounds fixed the waits they were shown; the same shape came back
// elsewhere (the HEAD | Staged | Local window's local write after its encoding check, a partial
// Rollback after reading the file and HEAD, a gutter Rollback after its byte check, a Move after a
// freeze began). This scan finds, in the code that edits documents, writes files the user has open,
// or records the changelists of lines, every write that follows an `await` in the same function,
// and requires a re-check between that last await and the write (the document's version / text /
// dirty state, the freeze guard, or a named `changed()` check) — or an entry below with its reason.
// A new write after a wait fails here until it checks again what it depends on.

const SRC = path.resolve(__dirname, "..");

/** The files: the document and tracker writes of the Commit view, the editor's markers, the compare / merge windows. */
const FILES = ["providers/CommitPanelProvider.ts", "providers/LineStatusMarkers.ts", "providers/MergeConflictsPanels.ts"];

/** The writes: a document edited or saved, the working file written, the window's local write, the lines' changelists recorded. */
const WRITE = /^(?:applyWorktreeEdit|saveWorktreeDocument|writeWorktreeFile|writeLocal|setRangeAssignments)$/;

/** A re-check of what the write depends on (code only: comments are not code). */
const RECHECK = /unchangedSince\(|\.version!==|getText\(\)!==|\.isDirty!==|changed\(\)/;

/** Writes after a wait without a re-check in between, each with why none is needed. Key: "file :: function :: write". */
const ALLOWED: Record<string, string> = {
  "providers/MergeConflictsPanels.ts :: showThreeVersionsDiff > writeLocal :: saveWorktreeDocument":
    "The save follows the window's own edit of the document (the wait is applyWorktreeEdit itself); typing during the save is saved with it and found after it (readLocal(after).text !== written: the window's version is not taken as its own)",
  "providers/LineStatusMarkers.ts :: LineStatusMarkers._applyRollback > apply :: saveWorktreeDocument":
    "The save of a document that was not modified follows the Rollback's own edit (the wait is applyWorktreeEdit itself), as IntelliJ's document is saved after the change; what is checked before the edit is re-checked right before it",
};

function parse(file: string): ts.SourceFile {
  return ts.createSourceFile(file, fs.readFileSync(path.join(SRC, file), "utf8"), ts.ScriptTarget.Latest, true);
}

function walk(node: ts.Node, visit: (node: ts.Node) => void): void {
  visit(node);
  node.forEachChild((child) => walk(child, visit));
}

const isFunction = (node: ts.Node): node is ts.FunctionLikeDeclaration =>
  ts.isFunctionDeclaration(node) || ts.isMethodDeclaration(node) || ts.isArrowFunction(node) || ts.isFunctionExpression(node) || ts.isConstructorDeclaration(node);

function functionOf(node: ts.Node): ts.FunctionLikeDeclaration | undefined {
  for (let current = node.parent; current; current = current.parent) if (isFunction(current)) return current;
  return undefined;
}

function nameOf(fn: ts.FunctionLikeDeclaration | undefined): string {
  const names: string[] = [];
  for (let current: ts.Node | undefined = fn; current; current = current.parent) {
    if (!isFunction(current)) continue;
    let name: string | undefined;
    if ((ts.isMethodDeclaration(current) || ts.isFunctionDeclaration(current)) && current.name) {
      name = current.name.getText();
      if (ts.isClassDeclaration(current.parent) && current.parent.name) name = `${current.parent.name.text}.${name}`;
    } else if (ts.isVariableDeclaration(current.parent)) {
      name = current.parent.name.getText();
    } else if (ts.isPropertyAssignment(current.parent)) {
      name = current.parent.name.getText();
    }
    if (name) names.unshift(name);
  }
  return names.join(" > ") || "<module>";
}

/** The source with its comments blanked (same positions); string and template contents kept. */
const blanked = new Map<ts.SourceFile, string>();
function withoutComments(source: ts.SourceFile): string {
  let out = blanked.get(source);
  if (out !== undefined) return out;
  const chars = source.text.split("");
  walk(source, (node) => {
    for (const ranges of [ts.getLeadingCommentRanges(source.text, node.getFullStart()), ts.getTrailingCommentRanges(source.text, node.getEnd())]) {
      for (const range of ranges ?? []) for (let i = range.pos; i < range.end; i++) if (chars[i] !== "\n") chars[i] = " ";
    }
  });
  out = chars.join("");
  blanked.set(source, out);
  return out;
}

/** The code of a stretch of the source, without comments and whitespace. */
function code(source: ts.SourceFile, start: number, end: number): string {
  return withoutComments(source).slice(start, end).replace(/\s+/g, "");
}

/** An await whose value is returned or thrown: nothing of its function runs after it. */
function leavesFunction(node: ts.Node, fn: ts.Node | undefined): boolean {
  for (let current = node.parent; current && current !== fn; current = current.parent) {
    if (ts.isReturnStatement(current) || ts.isThrowStatement(current)) return true;
  }
  return false;
}

const calledName = (call: ts.CallExpression): string | undefined => {
  const callee = call.expression;
  if (ts.isIdentifier(callee)) return callee.text;
  if (ts.isPropertyAccessExpression(callee)) return callee.name.text;
  return undefined;
};

interface Finding { key: string; line: number; between: string }

/** Every write that follows an await of its function, and the code between the last such await and it. */
function scan(): { writes: number; unchecked: Finding[] } {
  let writes = 0;
  const unchecked: Finding[] = [];
  for (const file of FILES) {
    const source = parse(file);
    const awaits: ts.AwaitExpression[] = [];
    walk(source, (node) => {
      if (ts.isAwaitExpression(node)) awaits.push(node);
    });
    walk(source, (node) => {
      if (!ts.isCallExpression(node)) return;
      const name = calledName(node);
      if (!name || !WRITE.test(name)) return;
      writes++;
      const fn = functionOf(node);
      const start = node.getStart(source);
      // The last await of the same function that ends before the write (not the write's own await).
      const before = awaits
        .filter((candidate) => functionOf(candidate) === fn && candidate.getEnd() <= start && !leavesFunction(candidate, fn))
        .sort((a, b) => b.getEnd() - a.getEnd())[0];
      if (!before) return;
      const between = code(source, before.getEnd(), start);
      if (RECHECK.test(between)) return;
      unchecked.push({
        key: `${file} :: ${nameOf(fn)} :: ${name}`,
        line: source.getLineAndCharacterOfPosition(start).line + 1,
        between: between.slice(-160),
      });
    });
  }
  return { writes, unchecked };
}

describe("D23 I3 source scan: a write after a wait checks again what it depends on", () => {
  it("the scan sees the writes it is meant to see (a self-check)", () => {
    const { writes } = scan();
    expect(writes).toBeGreaterThan(10);
    expect(RECHECK.test("if(document.version!==before.version||document.isDirty!==before.dirty)return")).toBe(true);
    expect(RECHECK.test("constbytes=awaitencode(x);")).toBe(false);
  });

  it("every write after an await re-checks after that await, or is listed with its reason", () => {
    const { unchecked } = scan();
    const unlisted = unchecked.filter((finding) => !(finding.key in ALLOWED));
    expect(unlisted.map((finding) => `${finding.key} (line ${finding.line}) after: …${finding.between}`)).toEqual([]);
  });

  it("every listed exception still exists and has a reason (no stale entries)", () => {
    const keys = new Set(scan().unchecked.map((finding) => finding.key));
    for (const [key, reason] of Object.entries(ALLOWED)) {
      expect(keys.has(key), key).toBe(true);
      expect(reason.length, key).toBeGreaterThan(20);
    }
  });
});

describe("D23 I3: updating a branch of another worktree (GitService.updateTrackingBranch) plans again under that worktree's lock", () => {
  it("the merge there runs in the lock's task, after reading the plan, the branch checked out there and its operation state again", () => {
    const source = parse("git/GitService.ts");
    let task: ts.Node | undefined;
    walk(source, (node) => {
      if (ts.isCallExpression(node) && calledName(node) === "withRepositoryLock" && nameOf(functionOf(node)).startsWith("GitService.updateTrackingBranch")) {
        task = node.arguments[2];
      }
    });
    expect(task, "the worktree's lock is taken in updateTrackingBranch").toBeDefined();
    const text = code(source, task!.getStart(source), task!.getEnd());
    const merge = text.indexOf('"merge","--ff-only"');
    expect(merge).toBeGreaterThan(0);
    for (const check of ["_branchUpdatePlan(", '"symbolic-ref"', "getOperationState()", '"ls-files","-u"']) {
      const at = text.indexOf(check);
      expect(at, check).toBeGreaterThan(-1);
      expect(at, `${check} before the merge`).toBeLessThan(merge);
    }
  });
});
