import { describe, expect, it } from "vitest";
import * as fs from "node:fs";
import * as path from "node:path";
import * as ts from "typescript";

// D24 source scans: the root causes of D24, held for the whole code base rather than the places
// that were reported.
// I3 (tracker): a Commit view write of a file's tracker state (setRangeAssignments / moveFile) that
//   follows a wait must check, after that last wait, that the file's tracker state (and the document
//   it was resolved from) is still the one it was worked out from — `stillCurrent` — not only the
//   freeze guard (d23RevalidateScan accepts `unchangedSince`, which says nothing about a move of the
//   file's lines meanwhile).
// I3 (index): every write of an index entry from content made earlier names the entry it was made
//   from (writeIndexContent's `expected`), checked in the repository's lock.
// I3 (branch): an operation on "the current branch" chosen in a dialog (the Push Rejected update,
//   Pull, Merge, Rebase) checks the branch in the lock, right before the Git command.
// Commit: a partial commit whose real index is not brought to HEAD afterwards is a commit that was
//   made (IndexNotSyncedError): every commit of the Commit view goes through `_committed`.
// Watchers: Git's files are watched in the Git directory / common directory resolved for the
//   repository, never as `<root>/.git/…` (a linked worktree's or a submodule's `.git` is a file).
// Binary: a NUL byte alone does not make content binary (UTF-16 text has them): the providers use
//   isBinaryContent, which looks at the byte order mark and the encoding set.

const SRC = path.resolve(__dirname, "..");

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
    }
    if (name) names.unshift(name);
  }
  return names.join(" > ") || "<module>";
}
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
const code = (source: ts.SourceFile, start: number, end: number) => withoutComments(source).slice(start, end).replace(/\s+/g, "");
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
/** Every .ts file of the extension (not the tests, not the webviews). */
function extensionFiles(): string[] {
  const out: string[] = [];
  const visit = (dir: string) => {
    for (const entry of fs.readdirSync(path.join(SRC, dir), { withFileTypes: true })) {
      const relative = path.join(dir, entry.name);
      if (entry.isDirectory()) {
        if (entry.name !== "test" && entry.name !== "webview") visit(relative);
      } else if (entry.name.endsWith(".ts")) out.push(relative.split(path.sep).join("/"));
    }
  };
  visit("");
  return out;
}

// ── I3 (tracker) ──

const TRACKER_WRITE = /^(?:setRangeAssignments|moveFile)$/;
/** The tracker state checked again: the resolve's own check, or a caller's. */
const TRACKER_RECHECK = /stillCurrent\(/;
/** Writes after a wait that need no tracker re-check, with why. Key: "file :: function :: write". */
const TRACKER_ALLOWED: Record<string, string> = {
  "providers/CommitPanelProvider.ts :: CommitPanelProvider._handleMessageForService :: this._getChangelistManager().moveFile(msg.filePath,msg.changelistId)":
    "move-to-changelist: the user's own target for the whole file, nothing worked out from a read (the await before it is another case of the switch)",
  "providers/CommitPanelProvider.ts :: CommitPanelProvider._handleMessageForService :: manager.moveFile(filePath,list.id)":
    "New Changelist with the selected files: the user's own target, nothing read before it (the await before it is another case of the switch)",
  "providers/CommitPanelProvider.ts :: CommitPanelProvider._handleMessageForService :: manager.moveFile(msg.filePath,manager.ownerOf(msg.filePath))":
    "Move Lines: a file not listed yet is listed in its own changelist first, read synchronously right there (the await before it is another case of the switch)",
  "providers/CommitPanelProvider.ts :: CommitPanelProvider._handleMessageForService :: manager.moveFile(filePath,target)":
    "Move to Another Changelist of a whole file (no lines of several changelists): the user's own target; the partial files of the same loop re-check stillCurrent before their writes",
};

function trackerScan(): { writes: number; unchecked: Array<{ key: string; line: number; between: string }> } {
  const file = "providers/CommitPanelProvider.ts";
  const source = parse(file);
  const awaits: ts.AwaitExpression[] = [];
  walk(source, (node) => {
    if (ts.isAwaitExpression(node)) awaits.push(node);
  });
  let writes = 0;
  const unchecked: Array<{ key: string; line: number; between: string }> = [];
  walk(source, (node) => {
    if (!ts.isCallExpression(node)) return;
    const name = calledName(node);
    if (!name || !TRACKER_WRITE.test(name)) return;
    writes++;
    const fn = functionOf(node);
    const start = node.getStart(source);
    const before = awaits
      .filter((candidate) => functionOf(candidate) === fn && candidate.getEnd() <= start && !leavesFunction(candidate, fn))
      .sort((x, y) => y.getEnd() - x.getEnd())[0];
    if (!before) return;
    const between = code(source, before.getEnd(), start);
    if (TRACKER_RECHECK.test(between)) return;
    unchecked.push({ key: `${file} :: ${nameOf(fn)} :: ${code(source, start, node.getEnd())}`, line: source.getLineAndCharacterOfPosition(start).line + 1, between: between.slice(-140) });
  });
  return { writes, unchecked };
}

describe("D24 I3 (tracker): a write of a file's tracker state after a wait checks the state it was worked out from", () => {
  it("the scan sees the writes (a self-check)", () => {
    expect(trackerScan().writes).toBeGreaterThan(8);
  });

  it("every tracker write after a wait re-checks stillCurrent after it, or is listed with its reason", () => {
    const { unchecked } = trackerScan();
    const unlisted = unchecked.filter((finding) => !(finding.key in TRACKER_ALLOWED));
    expect(unlisted.map((finding) => `${finding.key} (line ${finding.line}) after: …${finding.between}`)).toEqual([]);
  });

  it("every listed exception still exists and has a reason", () => {
    const { unchecked } = trackerScan();
    // The listed writes (by line): only the user's own target, never a resolve's result.
    const keys = new Set(unchecked.map((finding) => finding.key));
    for (const [key, reason] of Object.entries(TRACKER_ALLOWED)) {
      expect(keys.has(key), key).toBe(true);
      expect(reason.length, key).toBeGreaterThan(20);
    }
  });

  it("_stillCurrent compares the tracker state (owner, ranges, changelists) and the document's version", () => {
    const source = parse("providers/CommitPanelProvider.ts");
    let body = "";
    walk(source, (node) => {
      if (ts.isMethodDeclaration(node) && node.name.getText() === "_stillCurrent") body = code(source, node.getStart(source), node.getEnd());
    });
    expect(body).toContain("trackerState(manager,viewPath)!==stamp.state");
    expect(body).toContain("document.version===stamp.version");
    const text = withoutComments(source).replace(/\s+/g, "");
    expect(text).toContain("manager.ownerOf(viewPath),manager.rangeAssignments(viewPath),manager.getAll().map(");
  });
});

// ── I3 (index) ──

describe("D24 I3 (index): every index write names the entry it was made from", () => {
  it("writeIndexContent: `expected` is required and given at every call (never undefined)", () => {
    let calls = 0;
    for (const file of extensionFiles()) {
      const source = parse(file);
      walk(source, (node) => {
        if (ts.isMethodDeclaration(node) && node.name.getText() === "writeIndexContent") {
          const expected = node.parameters[2];
          expect(expected && !expected.questionToken && !expected.initializer, `${file}: expected is required`).toBe(true);
        }
        if (!ts.isCallExpression(node) || calledName(node) !== "writeIndexContent") return;
        calls++;
        expect(node.arguments.length, `${file}:${source.getLineAndCharacterOfPosition(node.getStart()).line + 1}`).toBe(3);
        expect(node.arguments[2].getText(), file).not.toBe("undefined");
      });
    }
    expect(calls).toBeGreaterThanOrEqual(2);
  });
});

// ── I3 (branch) ──

describe("D24 I3 (branch): an operation on the branch a dialog named checks it in the lock, before Git runs", () => {
  const OPERATIONS: Record<string, { check: string; command: string }> = {
    pullWithFlags: { check: "_assertUpdateReady(", command: '"pull"' },
    pullWithOptions: { check: "_assertUpdateReady(", command: '["pull"]' },
    mergeBranchWithStrategy: { check: "_assertOnBranch(", command: "this.git(args)" },
    rebaseWithOptions: { check: "_assertOnBranch(", command: "this.git(args)" },
  };

  it("GitService: the check runs inside the lock's task, before the Git command", () => {
    const source = parse("git/GitService.ts");
    for (const [method, { check, command }] of Object.entries(OPERATIONS)) {
      let task = "";
      walk(source, (node) => {
        if (!ts.isCallExpression(node)) return;
        const name = calledName(node);
        if ((name === "_freezing" || name === "_locked") && nameOf(functionOf(node)) === `GitService.${method}`) task = code(source, node.getStart(source), node.getEnd());
      });
      expect(task, method).not.toBe("");
      const at = task.indexOf(check);
      expect(at, `${method}: ${check}`).toBeGreaterThan(-1);
      expect(at, `${method}: checked before ${command}`).toBeLessThan(task.indexOf(command));
    }
  });

  it("_assertUpdateReady reads the branch checked out, the operation state and the unmerged files", () => {
    const source = parse("git/GitService.ts");
    let body = "";
    let onBranch = "";
    walk(source, (node) => {
      if (ts.isMethodDeclaration(node) && node.name.getText() === "_assertUpdateReady") body = code(source, node.getStart(source), node.getEnd());
      if (ts.isMethodDeclaration(node) && node.name.getText() === "_assertOnBranch") onBranch = code(source, node.getStart(source), node.getEnd());
    });
    expect(body).toContain("_assertOnBranch(");
    expect(body).toContain("getOperationState()");
    expect(body).toContain('"ls-files","-u"');
    expect(onBranch).toContain('"symbolic-ref","-q","HEAD"');
  });

  it("the providers: every rejected-push update passes the branch pushed; the dialogs' answers pass the branch shown", () => {
    const source = parse("providers/GitLogPanelProvider.ts");
    const calls: string[] = [];
    walk(source, (node) => {
      if (ts.isCallExpression(node) && /^(?:pullWithFlags|pullWithOptions)$/.test(calledName(node) ?? "")) calls.push(code(source, node.getStart(source), node.getEnd()));
    });
    expect(calls.length).toBeGreaterThanOrEqual(3);
    for (const call of calls) expect(call, call).toMatch(/currentBranch:|,into,?\)$/);
    const text = withoutComments(source).replace(/\s+/g, "");
    expect(text).toContain("msg.allowUnrelatedHistories,msg.into,");
    expect(text).toContain("msg.options,msg.current)");
    const webview = fs.readFileSync(path.join(SRC, "webview/git-log/index.tsx"), "utf8").replace(/\s+/g, "");
    for (const sent of ['type:"pull-with-options",remote,branch,options:', 'type:"merge-branch-with-strategy"', 'type:"rebase-with-options"']) {
      const at = webview.indexOf(sent);
      expect(at, sent).toBeGreaterThan(-1);
      expect(webview.slice(at, webview.indexOf("});", at)), sent).toMatch(/into:|current:/);
    }
  });
});

// ── Commit ──

describe("D24: a commit whose index was not brought to HEAD is a commit that was made", () => {
  it("every commit of the Commit view goes through _committed (IndexNotSyncedError → committed, with a warning)", () => {
    const source = parse("providers/CommitPanelProvider.ts");
    const outside: string[] = [];
    let calls = 0;
    walk(source, (node) => {
      if (!ts.isCallExpression(node) || !/^(?:commit|commitSigned|createAmendFixup)$/.test(calledName(node) ?? "")) return;
      if (!ts.isPropertyAccessExpression(node.expression)) return;
      calls++;
      let inside = false;
      for (let current: ts.Node | undefined = node.parent; current; current = current.parent) {
        if (ts.isCallExpression(current) && calledName(current) === "_committed") inside = true;
      }
      if (!inside) outside.push(`line ${source.getLineAndCharacterOfPosition(node.getStart()).line + 1}: ${node.getText().slice(0, 80)}`);
    });
    expect(calls).toBeGreaterThanOrEqual(6);
    expect(outside).toEqual([]);
  });

  it("_commitPartialChanges: the real index's lock is checked before the commit; a failure to sync after it is an IndexNotSyncedError", () => {
    const source = parse("git/GitService.ts");
    let body = "";
    walk(source, (node) => {
      if (ts.isMethodDeclaration(node) && node.name.getText() === "_commitPartialChanges") body = code(source, node.getStart(source), node.getEnd());
    });
    expect(body.indexOf("this._assertIndexUnlocked()")).toBeGreaterThan(-1);
    expect(body.indexOf("this._assertIndexUnlocked()")).toBeLessThan(body.indexOf("_withTemporaryIndex("));
    expect(body).toMatch(/catch\(error\)\{thrownewIndexNotSyncedError\(/);
  });
});

// ── Watchers ──

describe("D24: Git's files are watched where the repository has them", () => {
  it("no watcher pattern names `.git/…` below a root (a worktree's or submodule's `.git` is a file)", () => {
    const found: string[] = [];
    for (const file of extensionFiles()) {
      const source = parse(file);
      walk(source, (node) => {
        if (!ts.isCallExpression(node)) return;
        const name = calledName(node);
        if (name !== "createFileSystemWatcher" && !(ts.isNewExpression(node.parent) && false)) return;
        const text = code(source, node.getStart(source), node.getEnd());
        if (/\.git\//.test(text)) found.push(`${file}: ${text.slice(0, 120)}`);
      });
      walk(source, (node) => {
        if (ts.isNewExpression(node) && node.expression.getText().endsWith("RelativePattern")) {
          const text = code(source, node.getStart(source), node.getEnd());
          if (/\.git\//.test(text)) found.push(`${file}: ${text.slice(0, 120)}`);
        }
      });
    }
    expect(found).toEqual([]);
  });
});

// ── Binary ──

/** NUL-byte checks that are not isBinaryContent, with why each is right where it is. */
const NUL_ALLOWED: Record<string, string> = {
  "providers/fileEncoding.ts :: isBinaryContent": "the check itself, after the byte order mark and the encoding set",
  "providers/GitFileContentProvider.ts :: isBinaryText": "decoded text (after the file's encoding and mark were applied): a NUL character left in it is binary content",
  "providers/MergeConflictsPanels.ts :: decodeVersion": "the fallback without workspace.decode: UTF-16 by its byte order mark is decoded first, a NUL after that is binary",
  "merge/IterativeMergeSession.ts :: decodeMergeContents": "the merge window decodes UTF-8 / Latin-1 only: content it cannot show as text (UTF-16 among it) is resolved by Accept Yours / Theirs, never written from a wrong decoding",
  "git/commitChecks.ts :: hasCrlfProblem": "GitCrlfProblemsDetector skips binary files by LoadTextUtil's NUL check; a UTF-16 file is skipped too (IntelliJ reads its separators through its charset; not checking it never blocks a commit)",
};

describe("D24: a NUL byte alone is not \"binary\" in the providers", () => {
  it("every NUL check is isBinaryContent or listed with its reason", () => {
    const found: string[] = [];
    for (const file of extensionFiles()) {
      const source = parse(file);
      walk(source, (node) => {
        if (!ts.isCallExpression(node) || calledName(node) !== "includes") return;
        const argument = node.arguments[0]?.getText();
        if (argument !== "0" && argument !== '"\\0"') return;
        found.push(`${file} :: ${nameOf(functionOf(node))}`);
      });
    }
    const unlisted = found.filter((key) => !(key in NUL_ALLOWED));
    expect(unlisted).toEqual([]);
    for (const key of Object.keys(NUL_ALLOWED)) expect(found, key).toContain(key);
  });

  it("the diff's working-file side is judged by isBinaryContent with the file's encoding", () => {
    const source = parse("providers/GitFileContentProvider.ts");
    let body = "";
    walk(source, (node) => {
      if (ts.isFunctionDeclaration(node) && node.name?.text === "binarySide") body = code(source, node.getStart(source), node.getEnd());
    });
    expect(body).toContain("isBinaryContent(bytes,awaitfileEncoding(uri)");
  });
});
