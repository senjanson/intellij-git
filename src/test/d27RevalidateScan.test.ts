import { describe, expect, it } from "vitest";
import * as fs from "node:fs";
import * as path from "node:path";
import * as ts from "typescript";

// D27 source scans: the root causes of D27, held for the whole code base.
// A text that is not the file's actual text is never recorded:
//   - _resolveFileOnce records (setRangeAssignments / moveFile) only when the text resolved is the
//     file's actual text (_isActualText: its open document's text, or with none open the file on
//     disk read as the last wait) — a snapshot (a closed tab's text, the file a commit saved) or a
//     reading made before HEAD was read is used, never recorded;
//   - _releaseIfNotPartial resolves without recording (record false) and checks the closed tab's
//     state before it waits; every caller of the resolve is known, with what it passes and why.
// Checked and done in one operation: the GitService methods that move HEAD after checking it check
//   it inside the same repository lock task as the move, after the last wait, and move HEAD from the
//   commit checked (update-ref with the old value, where the extension writes HEAD itself — Git's own
//   compare) or, Undo Commit, with Git's own `reset --soft` to the checked commit's parent by its id
//   (GitUncommitAction; D28: a terminal's Git command at that moment is not guarded against, as in
//   IntelliJ); callers that read HEAD and give it to an operation give it to one that checks it again
//   in its lock.

const SRC = path.resolve(__dirname, "..");

function parse(file: string): ts.SourceFile {
  const kind = file.endsWith(".tsx") ? ts.ScriptKind.TSX : ts.ScriptKind.TS;
  return ts.createSourceFile(file, fs.readFileSync(path.join(SRC, file), "utf8"), ts.ScriptTarget.Latest, true, kind);
}
function walk(node: ts.Node, visit: (node: ts.Node) => void): void {
  visit(node);
  node.forEachChild((child) => walk(child, visit));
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
const code = (source: ts.SourceFile, node: ts.Node) => withoutComments(source).slice(node.getStart(source), node.getEnd()).replace(/\s+/g, "");
const lineOf = (source: ts.SourceFile, node: ts.Node) => source.getLineAndCharacterOfPosition(node.getStart(source)).line + 1;
const calledName = (call: ts.CallExpression): string | undefined => {
  const callee = call.expression;
  if (ts.isIdentifier(callee)) return callee.text;
  if (ts.isPropertyAccessExpression(callee)) return callee.name.text;
  return undefined;
};
/** The method or function declaration a node belongs to (callbacks belong to it). */
function outerFunction(node: ts.Node): ts.MethodDeclaration | ts.FunctionDeclaration | undefined {
  let found: ts.MethodDeclaration | ts.FunctionDeclaration | undefined;
  for (let current = node.parent; current; current = current.parent) {
    if (ts.isMethodDeclaration(current) || ts.isFunctionDeclaration(current)) found = current;
  }
  return found;
}
const nameOf = (fn: ts.MethodDeclaration | ts.FunctionDeclaration | undefined) => (fn && fn.name ? fn.name.getText() : "<module>");
function method(source: ts.SourceFile, name: string): ts.MethodDeclaration {
  let found: ts.MethodDeclaration | undefined;
  walk(source, (node) => {
    if (ts.isMethodDeclaration(node) && node.name.getText() === name && node.body) found = node;
  });
  expect(found, name).toBeDefined();
  return found!;
}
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
const GIT_CALLS = new Set(["git", "gitAllowNonZero", "gitBuffer"]);
/** The literal words of a call `….git(["cmd", …], …)` (non-literals as "…"). */
function gitWords(call: ts.CallExpression): string[] | undefined {
  const name = calledName(call);
  if (!name || !GIT_CALLS.has(name)) return undefined;
  const first = call.arguments[0];
  if (!first || !ts.isArrayLiteralExpression(first)) return undefined;
  const words = first.elements.map((element) => (ts.isStringLiteralLike(element) ? element.text : "…"));
  return words.length && words[0] !== "…" ? words : undefined;
}
const awaitsIn = (node: ts.Node) => {
  const out: ts.AwaitExpression[] = [];
  walk(node, (child) => {
    if (ts.isAwaitExpression(child)) out.push(child);
  });
  return out;
};
const isHead = (word: string) => /^HEAD(?:$|[~^@:])/.test(word);

describe("D27 a text that is not the file's actual text is never recorded", () => {
  const source = parse("providers/CommitPanelProvider.ts");

  it("_isActualText: the open document shows the text, else the file on disk (read by the resolve) is it", () => {
    expect(code(source, method(source, "_isActualText"))).toMatch(
      /constdocument=\(vscode\.workspace\.textDocuments\?\?\[\]\)\.find\(\(candidate\)=>candidate\.uri\.scheme==="file"&&candidate\.uri\.fsPath===absolute\);returndocument\?document\.getText\(\)===text:onDisk!==undefined&&sameLines\(onDisk,text\);\}$/,
    );
  });

  it("_resolveFileOnce records only when the text resolved is the file's actual text, checked after the last wait (the file on disk read last)", () => {
    const fn = method(source, "_resolveFileOnce");
    const findings: string[] = [];
    // The decision: the editor's initial text while the file has no state, else _isActualText.
    let recording: ts.VariableDeclaration | undefined;
    let onDisk: ts.VariableDeclaration | undefined;
    walk(fn, (node) => {
      if (ts.isVariableDeclaration(node) && node.name.getText() === "recording") recording = node;
      if (ts.isVariableDeclaration(node) && node.name.getText() === "onDisk") onDisk = node;
    });
    expect(recording && onDisk).toBeTruthy();
    expect(code(source, recording!)).toBe(
      "recording=record&&(initial!==undefined?this._showsText(stamp.absolute,current)||manager.rangeAssignments(viewPath).length===0:this._isActualText(stamp.absolute,current,onDisk))",
    );
    // The file on disk is read when nothing else shows the file, and it is the last wait before the decision.
    expect(code(source, onDisk!)).toBe("onDisk=record&&initial===undefined&&!document?awaitthis._currentText(relative,service.workspaceRoot).catch(()=>undefined):undefined");
    const before = awaitsIn(fn).filter((node) => node.getEnd() <= recording!.getStart(source));
    const last = before.reduce((a, b) => (a.getEnd() > b.getEnd() ? a : b));
    expect(last.getStart(source) >= onDisk!.getStart(source) && last.getEnd() <= onDisk!.getEnd(), `the last wait is line ${lineOf(source, last)}`).toBe(true);
    // Every write: inside `if (recording)`, except the file gone (the live text only: there is no text to keep).
    walk(fn, (node) => {
      if (!ts.isCallExpression(node) || !["setRangeAssignments", "moveFile"].includes(calledName(node) ?? "")) return;
      let guarded = false;
      for (let current = node.parent; current && current !== fn; current = current.parent) {
        if (ts.isIfStatement(current) && current.expression.getText() === "recording") guarded = true;
      }
      const gone = code(source, node.parent.parent) === "if(record&&live)manager.setRangeAssignments(viewPath,[]);";
      if (!guarded && !gone) findings.push(`line ${lineOf(source, node)}: ${code(source, node)}`);
    });
    expect(findings).toEqual([]);
  });

  it("_releaseIfNotPartial resolves without recording, and a closed tab whose state changed since is not resolved at all", () => {
    const fn = method(source, "_releaseIfNotPartial");
    const resolves: string[] = [];
    walk(fn, (node) => {
      if (ts.isCallExpression(node) && ["_resolveFile", "_resolveSafely", "_resolveFileOnce"].includes(calledName(node) ?? "")) resolves.push(code(source, node));
    });
    expect(resolves.length).toBeGreaterThanOrEqual(1);
    for (const call of resolves) expect(call, call).toMatch(/,false\)$/);
    const body = code(source, fn.body!);
    const check = body.indexOf("if(snapshot&&trackerState(manager,viewPath)!==snapshot.state)return;");
    expect(check).toBeGreaterThan(0);
    expect(check).toBeLessThan(body.indexOf("await"));
    // The one write: the release, last.
    const writes: string[] = [];
    walk(fn, (node) => {
      if (ts.isCallExpression(node) && ["setRangeAssignments", "moveFile", "assignRanges"].includes(calledName(node) ?? "")) writes.push(code(source, node));
    });
    expect(writes).toEqual(["manager.setRangeAssignments(viewPath,[])"]);
    expect(body).toMatch(/manager\.setRangeAssignments\(viewPath,\[\]\);\}$/);
    // _resolveSafely passes `record` on.
    expect(code(source, method(source, "_resolveSafely"))).toContain("returnawaitthis._resolveFile(manager,viewPath,text,commits,guard,record);");
  });

  // Every resolve of a file's ranges: who resolves which text, and whether it records.
  const CALLERS: Record<string, string> = {
    "_changesToCommit|this._resolveFile(manager,view,saved.text,commits)": "a commit: the file as saved — recorded only while it is the file's actual text (the document after saving, or the file on disk)",
    "_changelistPart|this._resolveFile(manager,viewPath,saved.text,undefined,options.guard,false)": "a patch or a shelf of the file as saved: not recorded",
    "_changelistPart|this._resolveFile(manager,viewPath,options.live,undefined,options.guard)": "Rollback / Move to Another Changelist: the live text (read again by every attempt; stillCurrent, _isActualText)",
    "_updatePartialChangelists|this._resolveSafely(manager,filePath,undefined,commits,guard)": "the view's refresh: the live text",
    "_releaseIfNotPartial|this._resolveSafely(manager,viewPath,snapshot?.text,commits,guard,false)": "the release of a closed editor's state: decides, records nothing",
    "_resolveSafely|this._resolveFile(manager,viewPath,text,commits,guard,record)": "passes its caller's text and `record` on",
    "_onEditorTabs|this._resolveSafely(manager,file.viewPath,opened===undefined?undefined:{initial:opened},commits,guard)": "an editor opened: its initial text, recorded only while the file has no state (PartialLocalLineStatusTracker's initial state)",
    "moveLinesToAnotherChangelist|this._resolveFile(manager,viewPath,undefined,undefined,guard)": "Move Lines: the live text",
    "_handleMessageForService|this._resolveFile(manager,msg.filePath,undefined,undefined,guard)": "the Move Lines dialog's OK: the live text",
  };

  it("every resolve of a file's ranges is known: the text it passes, and whether it records", () => {
    const found: string[] = [];
    for (const file of extensionFiles()) {
      const parsed = parse(file);
      walk(parsed, (node) => {
        if (!ts.isCallExpression(node) || !["_resolveFile", "_resolveSafely", "_resolveFileOnce"].includes(calledName(node) ?? "")) return;
        found.push(`${nameOf(outerFunction(node))}|${code(parsed, node)}`);
      });
    }
    const unknown = found.filter((key) => !CALLERS[key] && !key.startsWith("_resolveFile|this._resolveFileOnce("));
    expect(unknown).toEqual([]);
    for (const [key, reason] of Object.entries(CALLERS)) {
      expect(found, key).toContain(key);
      expect(reason.length).toBeGreaterThan(20);
    }
  });
});

describe("D27 checked and done in one operation: a move of HEAD checks it in the same lock task, after the last wait", () => {
  const LOCKS = new Set(["_locked", "_freezing", "_withIndexLock", "withRepositoryLock", "withRepositoryLocks"]);
  const CHANGES = /^(?:reset|update-ref|read-tree|checkout|switch|restore|commit|rebase|merge|cherry-pick|revert|branch|tag|stash|apply|update-index|rm|add)$/;

  /** The lock task (the function given to _locked/_freezing/…) a node runs in, if any. */
  function lockTask(node: ts.Node): ts.Node | undefined {
    for (let current: ts.Node | undefined = node.parent; current; current = current.parent) {
      if ((ts.isArrowFunction(current) || ts.isFunctionExpression(current)) && ts.isCallExpression(current.parent) && LOCKS.has(calledName(current.parent) ?? "")) return current;
    }
    return undefined;
  }

  /** The waits of `fn` before its lock is asked for (`lock`: the call taking it). */
  const waitsBeforeLock = (fn: ts.MethodDeclaration, lock: ts.CallExpression) =>
    awaitsIn(fn.body!).filter((wait) => wait.getEnd() <= lock.getStart(fn.getSourceFile()));

  /** GitService methods that read HEAD into a variable and compare it: the read, the check, the changes after it. */
  function headChecks(source: ts.SourceFile) {
    const out: Array<{ fn: ts.MethodDeclaration; reads: ts.Node[]; check: ts.Node; changes: ts.CallExpression[] }> = [];
    walk(source, (node) => {
      if (!ts.isMethodDeclaration(node) || !node.body) return;
      const names = new Set<string>();
      const reads: ts.Node[] = [];
      walk(node.body, (child) => {
        if (!ts.isVariableDeclaration(child) || !child.initializer || !ts.isIdentifier(child.name)) return;
        walk(child.initializer, (inner) => {
          if (!ts.isCallExpression(inner)) return;
          const words = gitWords(inner);
          if (words && words[0] === "rev-parse" && words.some(isHead) && !names.has(child.name.getText())) {
            names.add(child.name.getText());
            reads.push(child);
          }
        });
      });
      if (names.size === 0) return;
      let check: ts.Node | undefined;
      walk(node.body, (child) => {
        if (check) return;
        if (ts.isBinaryExpression(child) && [ts.SyntaxKind.EqualsEqualsEqualsToken, ts.SyntaxKind.ExclamationEqualsEqualsToken].includes(child.operatorToken.kind)
          && [child.left, child.right].some((side) => ts.isIdentifier(side) && names.has(side.text))) check = child;
        if (ts.isCallExpression(child) && ts.isPropertyAccessExpression(child.expression) && child.expression.name.text === "startsWith"
          && ts.isIdentifier(child.expression.expression) && names.has(child.expression.expression.text)) check = child;
      });
      if (!check) return;
      const changes: ts.CallExpression[] = [];
      walk(node.body, (child) => {
        if (!ts.isCallExpression(child) || child.getStart(source) < check!.getEnd()) return;
        const words = gitWords(child);
        if (words && CHANGES.test(words[0])) changes.push(child);
      });
      if (changes.length > 0) out.push({ fn: node, reads, check, changes });
    });
    return out;
  }

  const source = parse("git/GitService.ts");

  it("the scan sees the HEAD checks followed by changes (a self-check)", () => {
    const names = headChecks(source).map((found) => found.fn.name.getText());
    expect(names).toEqual(expect.arrayContaining(["uncommit", "syncIndexWithHead", "rewordCommit", "dropSelectedChanges"]));
  });

  it("a GitService method that checks HEAD and then changes something does both in one lock task, entered before any wait", () => {
    const findings: string[] = [];
    for (const { fn, reads, check, changes } of headChecks(source)) {
      const name = fn.name.getText();
      const task = lockTask(check);
      if (!task) {
        findings.push(`${name}: the check (line ${lineOf(source, check)}) is not in a lock task`);
        continue;
      }
      for (const read of reads) if (lockTask(read) !== task) findings.push(`${name}: HEAD read at line ${lineOf(source, read)} outside the check's lock task`);
      for (const change of changes) if (lockTask(change) !== task) findings.push(`${name}: line ${lineOf(source, change)} git ${gitWords(change)!.join(" ")} outside the check's lock task`);
      // Nothing waited for before the lock is asked for (what is checked is read in the lock).
      if (waitsBeforeLock(fn, task.parent as ts.CallExpression).length > 0) findings.push(`${name}: waits before taking the lock`);
    }
    expect(findings).toEqual([]);
  });

  // Methods that change HEAD with a command Git runs reading HEAD itself (no old value to give):
  // they check inside the lock (nothing of this extension runs between), but a terminal can.
  const HEAD_BY_GIT: Record<string, string> = {
    rewordCommit: "`git commit --amend` / `git rebase -i` read HEAD themselves; Git has no expected-old-value option for them (inside the lock: only a terminal can move HEAD between)",
    dropSelectedChanges: "`git commit --amend` / `git commit` (a fixup!) read HEAD themselves; no expected-old-value option (inside the lock)",
  };

  it("after HEAD was checked, HEAD is moved from the commit checked: update-ref with the old value — never `reset` of HEAD (but Undo Commit's reset --soft <checked commit's parent>)", () => {
    const findings: string[] = [];
    const seen = new Set<string>();
    for (const { fn, changes } of headChecks(source)) {
      const name = fn.name.getText();
      for (const change of changes) {
        const words = gitWords(change)!;
        const first = change.arguments[0] as ts.ArrayLiteralExpression;
        if (words[0] === "update-ref" && words.includes("HEAD")) {
          const index = words.indexOf("HEAD");
          const rest = first.elements.slice(index + 1);
          if (rest.length !== 2) findings.push(`${name}: line ${lineOf(source, change)} update-ref HEAD without the old value`);
          continue;
        }
        // D28: GitUncommitAction is Git's own `git reset --soft <parent>`, the parent of the commit
        // checked by its id (held exactly by the uncommit test below) — nothing else may reset HEAD.
        if (name === "uncommit" && code(source, change) === 'this.git(["reset","--soft",parent])') continue;
        // A reset of paths (the index only, after "--") does not move HEAD.
        if (words[0] === "reset" && !words.includes("--")) {
          findings.push(`${name}: line ${lineOf(source, change)} reset moves HEAD from whatever it is then`);
          continue;
        }
        if (words[0] === "commit" || words[0] === "rebase") {
          if (HEAD_BY_GIT[name]) seen.add(name);
          else findings.push(`${name}: line ${lineOf(source, change)} git ${words.join(" ")} after the check`);
        }
      }
    }
    expect(findings).toEqual([]);
    for (const [name, reason] of Object.entries(HEAD_BY_GIT)) {
      expect(seen.has(name), name).toBe(true);
      expect(reason.length).toBeGreaterThan(20);
    }
  });

  it("uncommit: the HEAD read last, compared with the commit, then Git's `reset --soft <parent>` of that commit — no wait in between", () => {
    const fn = method(source, "uncommit");
    const body = code(source, fn.body!);
    expect(body).toMatch(/^\{returnthis\._locked\("Gitundocommit",async\(\)=>\{/);
    const task = lockTask(awaitsIn(fn)[0])!;
    expect(task).toBeDefined();
    const text = code(source, task);
    const read = 'constnow=(awaitthis.gitAllowNonZero(["rev-parse","--verify","--quiet","HEAD^{commit}"])).trim();';
    const check = "if(now!==commit)thrownewCommitNotLastError(now);";
    // D28 (GitUncommitAction → GitResetOperation SOFT to commit.getParents().getFirst()): Git's own reset.
    const move = 'awaitthis.git(["reset","--soft",parent]);';
    // The whole task: the commit and its first parent (object ids Git printed for the commit given),
    // HEAD read last, the check, the reset — nothing else (no hand-made ORIG_HEAD / state clean-up).
    expect(text).toBe(
      'async()=>{constcommit=(awaitthis.git(["rev-parse","--verify",`${awaitthis.safeRev(head)}^{commit}`])).trim();'
      + 'constparent=(awaitthis.git(["rev-parse","--verify",`${commit}~1^{commit}`])).trim();'
      + read + check + move + "}",
    );
    expect(text).not.toMatch(/HEAD~|"update-ref"/);
  });

  it("extractSelectedChanges: one HEAD snapshot, read first — the branch check, the linear range and update-ref's old value", () => {
    const text = code(source, method(source, "extractSelectedChanges"));
    // GitInMemoryCommitEditingOperation.execute: initialHeadPosition, read before anything else.
    const read = 'returnthis._locked("Gitrebase",async()=>{constoldHead=(awaitthis.git(["rev-parse","--verify","HEAD^{commit}"])).trim();awaitthis._assertCommitOnCurrentBranch(hash,"extractchangesfrom",oldHead);';
    expect(text).toContain(read);
    expect(text).toContain("constlater=awaitthis._linearCommitsAfter(commit,oldHead);");
    expect(text).toContain('"update-ref","-m",`extractchangesfrom${commit.slice(0,8)}`,"HEAD",head,oldHead]');
    // HEAD is read once more only after update-ref failed (to tell why).
    const reads = text.match(/rev-parse[^\]]*HEAD/g) ?? [];
    expect(reads).toHaveLength(2);
    expect(text.lastIndexOf('"rev-parse","--verify","--quiet","HEAD^{commit}"')).toBeGreaterThan(text.indexOf('"update-ref"'));
    // No other HEAD: every Git call with "HEAD" is one of those three.
    expect(text.match(/"HEAD["^~]/g)).toHaveLength(3);
    // The branch check is made against the snapshot it is given.
    expect(code(source, method(source, "_assertCommitOnCurrentBranch"))).toContain('this.git(["merge-base","--is-ancestor",hash,awaitthis.safeRev(head)])');
    // findCommitsRange: from `head` along single parents to `commit`; empty only when head is commit.
    const range = code(source, method(source, "_linearCommitsAfter"));
    expect(range).toContain("`${awaitthis.safeRev(commit)}..${head}`");
    expect(range).toContain('constoutput=head===commit?"":');
    expect(range).toContain("for(letcurrent=head;current!==commit;){constparents=parentsOf.get(current);if(!parents)thrownewError(");
    expect(range).toContain("if(parents.length!==1)thrownewError(`Commit${current}has${parents.length}parents`);");
  });

  it("callers: HEAD read and given to an operation that moves it — only to one that checks it again in its lock", () => {
    // Operations that move HEAD or rewrite the branch, and whether they check the commit given against HEAD in their lock.
    const MOVES: Record<string, boolean> = {
      uncommit: true, syncIndexWithHead: true, extractSelectedChanges: true, dropSelectedChanges: true, rewordCommit: true, dropCommit: true,
      resetToCommit: false, resetToCommitKeep: false, squashIntoCommit: false, executeInteractiveRebase: false,
    };
    const findings: string[] = [];
    let seen = 0;
    for (const file of extensionFiles().filter((file) => file !== "git/GitService.ts")) {
      const parsed = parse(file);
      walk(parsed, (node) => {
        if (!(ts.isMethodDeclaration(node) || ts.isFunctionDeclaration(node) || ts.isArrowFunction(node)) || !node.body) return;
        // HEAD read into a variable: its name and the block it is declared in (a `case` of a switch is one).
        const heads: Array<{ name: string; scope: ts.Node; at: number }> = [];
        walk(node.body, (child) => {
          if (!ts.isVariableDeclaration(child) || !child.initializer || !ts.isIdentifier(child.name)) return;
          walk(child.initializer, (inner) => {
            if (!ts.isCallExpression(inner)) return;
            const words = gitWords(inner);
            if (!words || words[0] !== "rev-parse" || !words.some(isHead)) return;
            let scope: ts.Node = child;
            while (scope.parent && !ts.isBlock(scope) && !ts.isCaseClause(scope) && !ts.isSourceFile(scope)) scope = scope.parent;
            heads.push({ name: (child.name as ts.Identifier).text, scope, at: child.getEnd() });
          });
        });
        if (heads.length === 0) return;
        const isHeadRead = (arg: ts.Expression) => ts.isIdentifier(arg)
          && heads.some((head) => head.name === arg.text && arg.getStart(parsed) >= head.at && arg.getEnd() <= head.scope.getEnd());
        walk(node.body, (child) => {
          if (!ts.isCallExpression(child)) return;
          const name = calledName(child) ?? "";
          if (!(name in MOVES) || !child.arguments.some(isHeadRead)) return;
          seen++;
          if (!MOVES[name]) findings.push(`${file}:${lineOf(parsed, child)} ${code(parsed, child)}: ${name} does not check HEAD again in its lock`);
        });
      });
    }
    expect(seen).toBeGreaterThanOrEqual(2);
    expect(findings).toEqual([]);
    // And those that do, do it in their lock task (the test above), uncommit by update-ref's old value.
    for (const name of Object.keys(MOVES).filter((name) => MOVES[name])) {
      const fn = method(source, name);
      let lock: ts.CallExpression | undefined;
      walk(fn.body!, (node) => {
        if (!lock && ts.isCallExpression(node) && LOCKS.has(calledName(node) ?? "")) lock = node;
      });
      expect(lock, name).toBeDefined();
      expect(waitsBeforeLock(fn, lock!), name).toEqual([]);
      // Its HEAD check (if it reads HEAD) is in that lock task.
      for (const found of headChecks(source).filter((found) => found.fn === fn)) expect(lockTask(found.check), name).toBe(lock!.arguments.at(-1));
    }
  });
});
