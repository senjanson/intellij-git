import { describe, expect, it } from "vitest";
import * as fs from "node:fs";
import * as path from "node:path";
import * as ts from "typescript";

// D25 source scans: the root causes of D25, held for the whole code base.
// Index lock: a check of the real index followed by a write of it is made in Git's own index lock
//   (_withIndexLock / withIndexLock: index.lock created exclusively, the copy renamed over the
//   index) — the extension's lock alone does not keep another Git process out between the two.
//   No function reads the real index (ls-files) and then writes it (update-index, reset, apply,
//   rm --cached, …) without that lock; every write inside the lock goes to its copy (env).
// Known version: after a write, the version a window knows is what it wrote (the blob id written),
//   never the index read again (that may be another tool's change, then written over unasked).
// Live text: a resolve worked out again reads the file's live text again; a text taken earlier (a
//   snapshot) is never recorded as the tracker's state unless the document shows it; _stillCurrent
//   has no short cut that says "current" when the texts differ.
// Deferred: an action of a notification button that changes the repository later than the
//   notification was shown checks first that the state it was offered for is the state now.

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

const GIT_CALLS = new Set(["git", "gitAllowNonZero", "gitBuffer"]);
/** The Git command of a call `….git(["cmd", …], cwd?, env?)`: its literal words, and whether it is given an env. */
function gitCommand(call: ts.CallExpression): { words: string[]; env: boolean } | undefined {
  const name = calledName(call);
  if (!name || !GIT_CALLS.has(name)) return undefined;
  const first = call.arguments[0];
  if (!first || !ts.isArrayLiteralExpression(first)) return undefined;
  const words = first.elements.map((element) => (ts.isStringLiteralLike(element) ? element.text : "…"));
  if (!words.length || words[0] === "…") return undefined;
  const env = call.arguments.length >= 3 && call.arguments[2].getText() !== "undefined";
  return { words, env };
}
/** Reads the index (its entries). */
const readsIndex = (words: string[]) => words[0] === "ls-files" || (words[0] === "diff" && words.includes("--cached"));
/** Writes the index. */
const writesIndex = (words: string[]) =>
  words[0] === "update-index" || words[0] === "read-tree" || words[0] === "add" ||
  (words[0] === "reset" && !words.some((word) => /^--(?:soft|keep|merge|hard)$/.test(word))) ||
  (words[0] === "rm" && words.includes("--cached")) ||
  (words[0] === "apply" && words.some((word) => word === "--cached" || word === "--3way" || word === "--index"));
const LOCKED_BLOCKS = /^(?:_withIndexLock|withIndexLock|_withTemporaryIndex)$/;
/** The call is inside the callback of a call to _withIndexLock / withIndexLock / _withTemporaryIndex. */
function insideLockedBlock(node: ts.Node): string | undefined {
  for (let current = node.parent; current; current = current.parent) {
    if (ts.isCallExpression(current)) {
      const name = calledName(current);
      if (name && LOCKED_BLOCKS.test(name)) return name;
    }
  }
  return undefined;
}
/** The named function (method or function declaration) a node belongs to — nested callbacks belong to it. */
function outerFunction(node: ts.Node): ts.FunctionLikeDeclaration | undefined {
  let found: ts.FunctionLikeDeclaration | undefined;
  for (let current = node.parent; current; current = current.parent) {
    if (ts.isMethodDeclaration(current) || ts.isFunctionDeclaration(current)) found = current;
  }
  return found;
}

interface IndexUse { kind: "read" | "write"; real: boolean; locked?: string; line: number; text: string; helper?: string }

/** Per named function of a file: its reads and writes of the index (directly, or through a helper of the same file). */
function indexUses(file: string): Map<string, IndexUse[]> {
  const source = parse(file);
  const direct = new Map<string, IndexUse[]>();
  const keyOf = (fn: ts.FunctionLikeDeclaration | undefined) => nameOf(fn);
  walk(source, (node) => {
    if (!ts.isCallExpression(node)) return;
    const command = gitCommand(node);
    if (!command) return;
    const kind = readsIndex(command.words) ? "read" : writesIndex(command.words) ? "write" : undefined;
    if (!kind) return;
    const fn = outerFunction(node);
    const key = keyOf(fn);
    const list = direct.get(key) ?? [];
    list.push({ kind, real: !command.env, locked: insideLockedBlock(node), line: source.getLineAndCharacterOfPosition(node.getStart()).line + 1, text: code(source, node.getStart(source), node.getEnd()).slice(0, 90) });
    direct.set(key, list);
  });
  // Calls of the file's helpers that read or write the real index count as such reads and writes.
  const helpers = new Map<string, Set<"read" | "write">>();
  for (const [key, uses] of direct) {
    const short = key.split(" > ").pop()!.split(".").pop()!;
    const kinds = new Set(uses.filter((use) => use.real).map((use) => use.kind));
    if (kinds.size) helpers.set(short, kinds);
  }
  const all = new Map<string, IndexUse[]>([...direct].map(([key, uses]) => [key, [...uses]]));
  walk(source, (node) => {
    if (!ts.isCallExpression(node)) return;
    const name = calledName(node);
    const kinds = name ? helpers.get(name) : undefined;
    if (!kinds) return;
    const fn = outerFunction(node);
    const key = keyOf(fn);
    if (key.split(" > ").pop()!.split(".").pop() === name) return;
    // A helper given the copy's env works on the copy.
    const env = node.arguments.some((argument) => /^env$/.test(argument.getText()));
    for (const kind of kinds) {
      const list = all.get(key) ?? [];
      list.push({ kind, real: !env, locked: insideLockedBlock(node), line: source.getLineAndCharacterOfPosition(node.getStart()).line + 1, text: code(source, node.getStart(source), node.getEnd()).slice(0, 90), helper: name });
      all.set(key, list);
    }
  });
  return all;
}

describe("D25 index lock: the real index is checked and written in Git's index lock", () => {
  it("the scan sees the index's reads and writes (a self-check)", () => {
    const uses = [...indexUses("git/GitService.ts").values()].flat();
    expect(uses.filter((use) => use.kind === "read").length).toBeGreaterThan(5);
    expect(uses.filter((use) => use.kind === "write").length).toBeGreaterThan(10);
  });

  it("no function reads the real index and then writes the real index (outside Git's index lock)", () => {
    const findings: string[] = [];
    for (const file of extensionFiles()) {
      for (const [fn, uses] of indexUses(file)) {
        const reads = uses.filter((use) => use.kind === "read" && use.real && !use.locked);
        const writes = uses.filter((use) => use.kind === "write" && use.real);
        if (reads.length === 0 || writes.length === 0) continue;
        for (const write of writes.filter((candidate) => reads.some((read) => read.line <= candidate.line))) {
          findings.push(`${file} :: ${fn} :: line ${write.line} ${write.text} (after the read at line ${reads[0].line})`);
        }
      }
    }
    expect(findings).toEqual([]);
  });

  it("inside Git's index lock every write goes to the copy (env), never to the index the lock is renamed over", () => {
    const findings: string[] = [];
    for (const file of extensionFiles()) {
      for (const [fn, uses] of indexUses(file)) {
        for (const use of uses) {
          if (use.kind === "write" && use.real && use.locked && use.locked !== "_withTemporaryIndex") findings.push(`${file} :: ${fn} :: line ${use.line} ${use.text}`);
        }
      }
    }
    expect(findings).toEqual([]);
  });

  it("writeIndexContent and syncIndexWithHead check and write inside _withIndexLock, with the copy's env", () => {
    const source = parse("git/GitService.ts");
    const bodies: Record<string, string> = {};
    walk(source, (node) => {
      if (ts.isMethodDeclaration(node) && ["writeIndexContent", "syncIndexWithHead", "_withIndexLock"].includes(node.name.getText())) {
        bodies[node.name.getText()] = code(source, node.getStart(source), node.getEnd());
      }
    });
    expect(bodies.writeIndexContent).toMatch(/this\._withIndexLock\("[^"]+",async\(env\)=>/);
    expect(bodies.writeIndexContent).toMatch(/\["ls-files","-s","--",\.\.\.literalPathspecs\(\[filePath\]\)\],undefined,env\)/);
    expect(bodies.writeIndexContent).toMatch(/\["update-index","--add","--cacheinfo",[^\]]+\],undefined,env\)/);
    expect(bodies.writeIndexContent).toMatch(/returnblob;/);
    // The lock: created exclusively, Git's refusal when it exists, renamed only while it is this call's.
    expect(bodies._withIndexLock).toContain('worktreeFs.open(root,lockPath,"wx")');
    expect(bodies._withIndexLock).toContain("newIndexLockedError(lockPath)");
    expect(bodies._withIndexLock).toMatch(/if\(!stillOurs\(\)\)throw[^;]+;awaitlock\.close\(\);lock=undefined;awaitworktreeFs\.rename\(root,lockPath,indexPath\)/);
    expect(bodies._withIndexLock).toMatch(/constmine=!committed&&stillOurs\(\);awaitlock\?\.close\(\)[^;]*;if\(mine\)awaitworktreeFs\.unlink\(root,lockPath\)/);
    expect(bodies._withIndexLock).toContain('"--shared-index-path"');
  });
});

describe("D25 known version: after a write the window knows what it wrote, not the index read again", () => {
  /** writeSide of MergeConflictsPanels: the statement that writes the index and what follows it in its block. */
  function afterIndexWrite(): { following: string; statement: string } {
    const source = parse("providers/MergeConflictsPanels.ts");
    let found: { following: string; statement: string } | undefined;
    walk(source, (node) => {
      if (found || !ts.isCallExpression(node) || calledName(node) !== "writeIndexContent") return;
      let statement: ts.Node = node;
      while (statement.parent && !ts.isBlock(statement.parent)) statement = statement.parent;
      // The try statement of the write (its catch: the conflict) — what follows it in the block.
      let tryStatement: ts.Node = statement;
      for (let current: ts.Node | undefined = node; current; current = current.parent) if (ts.isTryStatement(current)) { tryStatement = current; break; }
      const block = tryStatement.parent as ts.Block;
      found = { statement: code(source, tryStatement.getStart(source), tryStatement.getEnd()), following: code(source, tryStatement.getEnd(), block.getEnd()) };
    });
    expect(found, "writeIndexContent in MergeConflictsPanels").toBeDefined();
    return found!;
  }

  it("nothing after the write reads the index (or a side) to learn the version it now has", () => {
    const { following } = afterIndexWrite();
    expect(following).not.toMatch(/readIndex\(|readSide\(|readBlob\(/);
  });

  it("the version known after the write is made of the blob writeIndexContent returned and the bytes written", () => {
    const { statement, following } = afterIndexWrite();
    expect(statement).toMatch(/blob=awaitservice\.writeIndexContent\(filePath,checked,/);
    expect(following).toMatch(/constwritten=awaitblobVersion\(blob,checked,encoding\);/);
    expect(following).toMatch(/lineage\[1\]\.expected=knownId\[1\]=written\.id;/);
  });

  it("in writeSide's index branch, nothing after the write reads the index except to show a refused write's conflict", () => {
    const source = parse("providers/MergeConflictsPanels.ts");
    let branch: ts.Statement | undefined;
    walk(source, (node) => {
      if (!ts.isVariableDeclaration(node) || node.name.getText() !== "writeSide" || !node.initializer) return;
      walk(node.initializer, (inner) => {
        if (!branch && ts.isIfStatement(inner) && inner.expression.getText().replace(/\s+/g, "") === "side===1") branch = inner.thenStatement;
      });
    });
    expect(branch, "writeSide: if (side === 1)").toBeDefined();
    const write = (() => {
      let call: ts.CallExpression | undefined;
      walk(branch!, (node) => { if (!call && ts.isCallExpression(node) && calledName(node) === "writeIndexContent") call = node; });
      return call!;
    })();
    expect(write).toBeDefined();
    // The catch of the write (IndexChangedError: the version found is the conflict's) is left out.
    let text = withoutComments(source).slice(write.getEnd(), branch!.getEnd());
    walk(branch!, (node) => {
      if (ts.isCatchClause(node) && node.getStart(source) > write.getEnd() - 200 && node.getStart(source) < write.getEnd() + 200) {
        const from = node.getStart(source) - write.getEnd();
        const to = node.getEnd() - write.getEnd();
        if (from >= 0) text = text.slice(0, from) + " ".repeat(to - from) + text.slice(to);
      }
    });
    expect(text.replace(/\s+/g, "")).not.toMatch(/readIndex\(|readSide\(|readBlob\(/);
  });
});

describe("D25 live text: a resolve worked out again reads the file's text again; a snapshot is not recorded", () => {
  const source = () => parse("providers/CommitPanelProvider.ts");
  const method = (name: string) => {
    const file = source();
    let body = "";
    walk(file, (node) => {
      if (ts.isMethodDeclaration(node) && node.name.getText() === name) body = code(file, node.getStart(file), node.getEnd());
    });
    expect(body, name).not.toBe("");
    return body;
  };

  it("_stillCurrent has no short cut that returns true (a text that differs is never current)", () => {
    const body = method("_stillCurrent");
    expect(body).not.toMatch(/returntrue/);
    expect(body).not.toMatch(/!==stamp\.text\)returntrue|current!==[^)]*\)return(?!false)/);
    expect(body).toMatch(/if\(stamp\.document\)returndocument===stamp\.document&&document\.version===stamp\.version&&sameLines\(document\.getText\(\),current\);returnthis\._showsText\(stamp\.absolute,current\);/);
  });

  it("each attempt reads the live text itself; _resolveFile reads no text before its attempts", () => {
    expect(method("_resolveFileOnce")).toMatch(/constlive=text===undefined\|\|typeoftext==="function";/);
    expect(method("_resolveFileOnce")).toMatch(/constcurrent=typeoftext==="string"\?text:typeoftext==="function"\?awaittext\(\):initial\?\?awaitthis\._currentText\(relative,service\.workspaceRoot\);/);
    const resolve = method("_resolveFile");
    expect(resolve).not.toMatch(/_currentText\(|getText\(|readSavedBytes\(/);
    expect(resolve).toMatch(/for\(letattempt=1;;attempt\+\+\)\{conststamp=this\._trackerStamp\(manager,viewPath\);constresolved=awaitthis\._resolveFileOnce\(manager,viewPath,text,/);
  });

  it("a snapshot is recorded only while the document shows it; every record of the resolve is under that condition", () => {
    const body = method("_resolveFileOnce");
    // (an editor's initial text: only while the file has no tracker state — never over a newer one)
    // D27 (stricter): besides the editor's initial text, only the file's actual text (_isActualText:
    // the document's, or with none open the file on disk read last) — _showsText said yes to any text with none open.
    expect(body).toMatch(/constrecording=record&&\(initial!==undefined\?this\._showsText\(stamp\.absolute,current\)\|\|manager\.rangeAssignments\(viewPath\)\.length===0:this\._isActualText\(stamp\.absolute,current,onDisk\)\);/);
    expect(body).toMatch(/if\(recording\)\{if\(state\.owner!==owner\)manager\.moveFile\(viewPath,state\.owner\);manager\.setRangeAssignments\(viewPath,state\.records\);/);
    expect(body).toMatch(/if\(record&&live\)manager\.setRangeAssignments\(viewPath,\[\]\);/);
    // No other record in it.
    expect(body.match(/setRangeAssignments\(|moveFile\(/g)).toHaveLength(3);
  });

  it("no caller gives a live editor text as a snapshot (it would be retried with that text)", () => {
    const file = source();
    const findings: string[] = [];
    walk(file, (node) => {
      if (!ts.isCallExpression(node)) return;
      const name = calledName(node);
      if (name === "_resolveFile" || name === "_resolveSafely" || name === "_releaseIfNotPartial") {
        const text = node.arguments[2];
        if (text && /getText\(\)/.test(text.getText())) findings.push(`${name}: ${code(file, node.getStart(file), node.getEnd())}`);
      }
      if (name === "_changelistPart") {
        const options = node.arguments[2];
        if (options && /\btext:/.test(options.getText())) findings.push(`${name}: ${code(file, node.getStart(file), node.getEnd())}`);
      }
    });
    expect(findings).toEqual([]);
  });
});

describe("D25 deferred: a notification button's later action checks the state it was offered for", () => {
  it("syncIndexWithHead requires the state of the commit and checks HEAD and the entries in Git's index lock before the reset", () => {
    const source = parse("git/GitService.ts");
    let body = "";
    walk(source, (node) => {
      if (!ts.isMethodDeclaration(node) || node.name.getText() !== "syncIndexWithHead") return;
      const expected = node.parameters[1];
      expect(expected && !expected.questionToken && !expected.initializer, "the expected state is required").toBe(true);
      body = code(source, node.getStart(source), node.getEnd());
    });
    const at = (pattern: string) => body.indexOf(pattern);
    expect(at("this._withIndexLock(")).toBeGreaterThan(0);
    expect(at('"rev-parse"')).toBeGreaterThan(at("this._withIndexLock("));
    expect(at("this._indexEntriesOf(paths,env)")).toBeGreaterThan(at('"rev-parse"'));
    expect(at('["reset","-q",head,"--",...literalPathspecs([...paths])],undefined,env)')).toBeGreaterThan(at("this._indexEntriesOf(paths,env)"));
    expect(body).toMatch(/thrownewStagingAreaChangedError\(true/);
    expect(body).toMatch(/thrownewStagingAreaChangedError\(false,changed/);
  });

  it("every syncIndexWithHead call gives the state (two arguments)", () => {
    let calls = 0;
    for (const file of extensionFiles()) {
      const source = parse(file);
      walk(source, (node) => {
        if (!ts.isCallExpression(node) || calledName(node) !== "syncIndexWithHead") return;
        calls++;
        expect(node.arguments.length, `${file}:${source.getLineAndCharacterOfPosition(node.getStart()).line + 1}`).toBe(2);
        expect(node.arguments[1].getText()).not.toBe("undefined");
      });
    }
    expect(calls).toBeGreaterThanOrEqual(2);
  });

  /**
   * Non-modal notifications with buttons whose action changes the repository (or the extension's
   * stores): each listed with the check its action makes first — what makes it safe however late it
   * is clicked. A new one must be added here with its check.
   */
  const DEFERRED: Record<string, { check: RegExp; why: string }> = {
    "providers/CommitPanelProvider.ts :: CommitPanelProvider._warnIndexNotSynced": {
      check: /syncIndexWithHead\(error\.paths,error\.state\)/,
      why: "Update Staging Area: syncIndexWithHead resets only while HEAD is the commit and the files' staged entries are the ones from the failure (checked in Git's index lock)",
    },
    "providers/GitLogPanelProvider.ts :: GitLogPanelProvider._deleteBranchLikeIntelliJ": {
      check: /\["branch","--",name,tip\]/,
      why: "Restore of a deleted branch: `git branch -- <name> <tip>` creates it — a branch of that name made since is not replaced (no -f)",
    },
    "providers/GitLogPanelProvider.ts :: GitLogPanelProvider._deleteTagLikeIntelliJ": {
      check: /\["update-ref",`refs\/tags\/\$\{name\}`,target,""\]/,
      why: "Restore of a deleted tag: update-ref with the old value \"\" creates it only while there is no tag of that name (GitDeleteTagOperation.rollback: `git tag`, which refuses an existing one)",
    },
    "providers/GitLogPanelProvider.ts :: GitLogPanelProvider._notifyCommitEditingSuccess": {
      check: /if\(\(awaitthis\._headOf\(service\)\)!==newHead\)/,
      why: "Undo of a commit edit: only while HEAD is the edit's result (GitCommitEditingOperationResult.Complete.undo)",
    },
    "providers/CommitPanelProvider.ts :: CommitPanelProvider._handleMessageForService": {
      check: /manager\.restoreEntry\(msg\.id,originalDate\)/,
      why: "Undo of a shelf deletion: restores the extension's own shelf entry (its recycled date), no repository state",
    },
  };

  /** Functions with a non-modal notification that has buttons and, after it, a change of the repository or a store. */
  function deferredActions(): Map<string, string> {
    const found = new Map<string, string>();
    const CHANGE = /\.git\(\["(?:update-index|reset|update-ref|branch|tag|checkout|rm|add|apply|stash|commit|merge|rebase|push)"|\.syncIndexWithHead\(|\.resetToCommitKeep\(|\.restoreEntry\(|\.deleteRemoteTag\(|\.setUpstream\(/;
    for (const file of extensionFiles().filter((candidate) => candidate.startsWith("providers/"))) {
      const source = parse(file);
      walk(source, (node) => {
        if (!ts.isCallExpression(node)) return;
        const name = calledName(node);
        const notification = (name && /^show(?:Warning|Information|Error)Message$/.test(name)) || name === "_notifyWithActions";
        if (!notification) return;
        const args = node.arguments;
        if (args.some((argument) => /modal:true/.test(argument.getText().replace(/\s+/g, "")))) return;
        const buttons = name === "_notifyWithActions" ? args.length >= 3 : args.slice(1).some((argument) => ts.isStringLiteralLike(argument) || ts.isIdentifier(argument));
        if (!buttons) return;
        const fn = outerFunction(node);
        if (!fn) return;
        const after = code(source, node.getStart(source), fn.getEnd());
        if (CHANGE.test(after)) found.set(`${file} :: ${nameOf(fn)}`, after);
      });
    }
    return found;
  }

  it("the scan sees the notifications whose buttons change something (a self-check)", () => {
    expect(deferredActions().size).toBeGreaterThanOrEqual(4);
  });

  it("each such notification's action is listed, and its code makes the listed check", () => {
    const findings: string[] = [];
    for (const [key, after] of deferredActions()) {
      const listed = DEFERRED[key];
      if (!listed) findings.push(`${key}: not listed (what does its later action check first?)`);
      else if (!listed.check.test(after)) findings.push(`${key}: does not make its check ${listed.check}`);
    }
    expect(findings).toEqual([]);
    for (const [key, listed] of Object.entries(DEFERRED)) expect(listed.why.length, key).toBeGreaterThan(30);
  });
});
