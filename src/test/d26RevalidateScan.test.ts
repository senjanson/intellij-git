import { describe, expect, it } from "vitest";
import * as fs from "node:fs";
import * as path from "node:path";
import * as ts from "typescript";

// D26 source scans: the root causes of D26, held for the whole code base.
// Checked is what is used: what a check found (a document's text, an editor not open, HEAD being a
//   commit) is still so when the write derived from it is made — checked after the last wait, and
//   the write names what was checked (the commit's id), never a reference read again (HEAD).
//   - _stillCurrent with a document compares its text with the text resolved (a document kept
//     loaded after its tab closed may be the stamp's document while showing another text);
//   - a release of a file's tracker state (setRangeAssignments(…, [])) after a wait checks, after
//     the last wait, that no editor shows the file (checkIfTrackerCanBeReleased);
//   - after HEAD was read and compared, the Git commands that change something do not name HEAD.
// Records by path: a record keyed by file paths has no prototype (pathRecord / Object.create(null))
//   or is a Map; a record from elsewhere (a message) is read by its own entries (ownEntry) — a file
//   named "constructor", "toString" or "__proto__" is a file like any other.

const SRC = path.resolve(__dirname, "..");

function parse(file: string): ts.SourceFile {
  const kind = file.endsWith(".tsx") ? ts.ScriptKind.TSX : ts.ScriptKind.TS;
  return ts.createSourceFile(file, fs.readFileSync(path.join(SRC, file), "utf8"), ts.ScriptTarget.Latest, true, kind);
}
function walk(node: ts.Node, visit: (node: ts.Node) => void): void {
  visit(node);
  node.forEachChild((child) => walk(child, visit));
}
const isFunction = (node: ts.Node): node is ts.FunctionLikeDeclaration =>
  ts.isFunctionDeclaration(node) || ts.isMethodDeclaration(node) || ts.isArrowFunction(node) || ts.isFunctionExpression(node) || ts.isConstructorDeclaration(node);
/** The named function (method or function declaration) a node belongs to — nested callbacks belong to it. */
function outerFunction(node: ts.Node): ts.FunctionLikeDeclaration | undefined {
  let found: ts.FunctionLikeDeclaration | undefined;
  for (let current = node.parent; current; current = current.parent) {
    if (ts.isMethodDeclaration(current) || ts.isFunctionDeclaration(current)) found = current;
  }
  return found;
}
const nameOf = (fn: ts.FunctionLikeDeclaration | undefined) => (fn && fn.name ? fn.name.getText() : "<module>");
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
const lineOf = (source: ts.SourceFile, node: ts.Node) => source.getLineAndCharacterOfPosition(node.getStart(source)).line + 1;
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
/** The literal words of a call `….git(["cmd", …], …)` (non-literals as "…"). */
function gitWords(call: ts.CallExpression): string[] | undefined {
  const name = calledName(call);
  if (!name || !GIT_CALLS.has(name)) return undefined;
  const first = call.arguments[0];
  if (!first || !ts.isArrayLiteralExpression(first)) return undefined;
  const words = first.elements.map((element) => (ts.isStringLiteralLike(element) ? element.text : "…"));
  return words.length && words[0] !== "…" ? words : undefined;
}
/** The awaits of `fn` (its own body and its callbacks') before `position`. */
function awaitsBefore(fn: ts.Node, position: number): ts.AwaitExpression[] {
  const out: ts.AwaitExpression[] = [];
  walk(fn, (node) => {
    if (ts.isAwaitExpression(node) && node.getEnd() <= position) out.push(node);
  });
  return out;
}

describe("D26 checked after the last wait: _stillCurrent and the release of a closed editor's state", () => {
  const source = () => parse("providers/CommitPanelProvider.ts");
  const method = (name: string) => {
    const file = source();
    let found: ts.MethodDeclaration | undefined;
    walk(file, (node) => {
      if (ts.isMethodDeclaration(node) && node.name.getText() === name) found = node;
    });
    expect(found, name).toBeDefined();
    return { file, node: found!, body: code(file, found!.getStart(file), found!.getEnd()) };
  };

  it("_stillCurrent: every way it says \"current\" compares the document's text with the text resolved", () => {
    const { file, node } = method("_stillCurrent");
    const findings: string[] = [];
    let returns = 0;
    walk(node, (child) => {
      if (!ts.isReturnStatement(child) || !child.expression) return;
      returns++;
      const expression = code(file, child.expression.getStart(file), child.expression.getEnd());
      if (expression === "false") return;
      // With a document: its text is the one resolved; without one: _showsText (none open, or it shows it).
      if (/sameLines\(document\.getText\(\),current\)/.test(expression) || /^this\._showsText\(stamp\.absolute,current\)$/.test(expression)) return;
      findings.push(`line ${lineOf(file, child)}: return ${expression}`);
    });
    expect(returns).toBeGreaterThanOrEqual(3);
    expect(findings).toEqual([]);
    // The branch with a document: the same document, the same version and its text the one resolved.
    const body = method("_stillCurrent").body;
    expect(body).toMatch(/if\(stamp\.document\)return[^;]*document===stamp\.document[^;]*document\.version===stamp\.version[^;]*sameLines\(document\.getText\(\),current\)[^;]*;/);
    // sameLines: the same text, its line separators aside (the editor makes mixed ones one) — nothing else.
    const text = withoutComments(source()).replace(/\s+/g, "");
    expect(text).toContain('functionsameLines(a:string,b:string|undefined):boolean{returnb!==undefined&&(a===b||a.replace(/\\r\\n?/g,"\\n")===b.replace(/\\r\\n?/g,"\\n"));}');
  });

  it("_showsText compares the open document's text with the text given", () => {
    expect(method("_showsText").body).toMatch(/returndocument\?document\.getText\(\)===text:true;/);
  });

  // A release made with no wait before it (the open editors read just before, in the same turn).
  const RELEASE_ALLOWED: Record<string, string> = {
    "_resolveFileOnce": "the file is gone (no live text: no document, no file) — there is no text to keep a tracker for; checked by _stillCurrent after the last wait",
  };

  it("every release of a file's tracker state after a wait checks, after the last wait, that no editor shows the file and its tracker state is unchanged", () => {
    const findings: string[] = [];
    const seen = new Set<string>();
    let releases = 0;
    for (const file of extensionFiles()) {
      const source = parse(file);
      walk(source, (node) => {
        if (!ts.isCallExpression(node) || calledName(node) !== "setRangeAssignments") return;
        const ranges = node.arguments[1];
        if (!ranges || !ts.isArrayLiteralExpression(ranges) || ranges.elements.length > 0) return;
        const fn = outerFunction(node);
        if (!fn) return;
        releases++;
        const awaits = awaitsBefore(fn, node.getStart(source));
        if (awaits.length === 0) return;
        const name = nameOf(fn);
        if (RELEASE_ALLOWED[name]) {
          seen.add(name);
          return;
        }
        const last = awaits.reduce((a, b) => (a.getEnd() > b.getEnd() ? a : b));
        const between = code(source, last.getEnd(), node.getStart(source));
        if (!/this\._openViewPaths\(\)\.has\(viewPath\)/.test(between) || !/trackerState\(manager,viewPath\)!==resolved\.stateAfter/.test(between)) {
          findings.push(`${file} :: ${name} :: line ${lineOf(source, node)}: no check of the open editors / of the resolve after the last wait`);
        }
      });
    }
    expect(releases).toBeGreaterThanOrEqual(3);
    expect(findings).toEqual([]);
    for (const [name, reason] of Object.entries(RELEASE_ALLOWED)) {
      expect(seen.has(name), name).toBe(true);
      expect(reason.length).toBeGreaterThan(20);
    }
  });

  it("_releaseIfNotPartial: an open editor, another tracker state than the closed tab's text goes with, or a live text not current keeps the state", () => {
    const body = method("_releaseIfNotPartial").body;
    // The state the release is decided on: the closed tab's (taken with its text when the tab closed), else the one before the resolve.
    expect(body).toMatch(/conststate=snapshot\?\.state\?\?trackerState\(manager,viewPath\);constresolved=awaitthis\._resolveSafely\(/);
    expect(body).toMatch(/if\(this\._openViewPaths\(\)\.has\(viewPath\)\|\|resolved\.stateBefore!==state\|\|trackerState\(manager,viewPath\)!==resolved\.stateAfter\)return;if\(!snapshot&&!resolved\.stillCurrent\(\)\)return;manager\.setRangeAssignments\(viewPath,\[\]\);\}$/);
    // The closed tab's state is taken with its text, when the tab closes (not when the view's turn comes).
    const tabFiles = method("_tabFiles").body;
    expect(tabFiles).toMatch(/files\.push\(\{viewPath,state:trackerState\(this\._getChangelistManager\(\),viewPath\),text,/);
  });
});

describe("D26 checked is what is used: after HEAD was checked, the Git commands that change something name the commit", () => {
  /** Git commands that change the repository (a read such as rev-parse, log or show may name HEAD). */
  const CHANGES = /^(?:reset|update-ref|read-tree|checkout|switch|restore|commit|rebase|merge|cherry-pick|revert|branch|tag|stash|apply|update-index|rm|add)$/;
  const isHead = (word: string) => /^HEAD(?:$|[~^@:])/.test(word);

  /** A function that reads HEAD (rev-parse … HEAD …) into a variable and compares it: the checks and the commands after the first. */
  function headChecks(file: string) {
    const source = parse(file);
    const out: Array<{ fn: string; check: number; after: string[] }> = [];
    walk(source, (node) => {
      if (!(ts.isMethodDeclaration(node) || ts.isFunctionDeclaration(node)) || !node.body) return;
      const reads = new Set<string>();
      walk(node.body, (child) => {
        if (!ts.isVariableDeclaration(child) || !child.initializer || !ts.isIdentifier(child.name)) return;
        let readsHead = false;
        walk(child.initializer, (inner) => {
          if (!ts.isCallExpression(inner)) return;
          const words = gitWords(inner);
          if (words && words[0] === "rev-parse" && words.some(isHead)) readsHead = true;
        });
        if (readsHead) reads.add(child.name.text);
      });
      if (reads.size === 0) return;
      let check = -1;
      walk(node.body, (child) => {
        if (check >= 0) return;
        const compared = (ts.isBinaryExpression(child) && [ts.SyntaxKind.EqualsEqualsEqualsToken, ts.SyntaxKind.ExclamationEqualsEqualsToken].includes(child.operatorToken.kind)
          && [child.left, child.right].some((side) => ts.isIdentifier(side) && reads.has(side.text)))
          || (ts.isCallExpression(child) && ts.isPropertyAccessExpression(child.expression) && child.expression.name.text === "startsWith"
            && ts.isIdentifier(child.expression.expression) && reads.has(child.expression.expression.text));
        if (compared) check = child.getEnd();
      });
      if (check < 0) return;
      const after: string[] = [];
      walk(node.body, (child) => {
        if (!ts.isCallExpression(child) || child.getStart(source) < check) return;
        const words = gitWords(child);
        if (words && CHANGES.test(words[0]) && words.some(isHead)) after.push(`line ${lineOf(source, child)}: git ${words.join(" ")}`);
      });
      out.push({ fn: nameOf(node), check, after });
    });
    return out;
  }

  it("the scan sees the HEAD checks (a self-check)", () => {
    const names = extensionFiles().flatMap((file) => headChecks(file).map((found) => found.fn));
    expect(names).toEqual(expect.arrayContaining(["syncIndexWithHead", "uncommit", "rewordCommit"]));
  });

  it("no Git command that changes something names HEAD after HEAD was checked", () => {
    const findings = extensionFiles().flatMap((file) => headChecks(file).flatMap((found) => found.after.map((what) => `${file} :: ${found.fn} :: ${what}`)));
    expect(findings).toEqual([]);
  });

  it("syncIndexWithHead resets to the commit checked (its id, read and compared with expected.head)", () => {
    const source = parse("git/GitService.ts");
    let body = "";
    walk(source, (node) => {
      if (ts.isMethodDeclaration(node) && node.name.getText() === "syncIndexWithHead") body = code(source, node.getStart(source), node.getEnd());
    });
    expect(body).toMatch(/if\(!expected\.head\|\|head!==expected\.head\)thrownewStagingAreaChangedError\(true/);
    expect(body).toContain('this.git(["reset","-q",head,"--",...literalPathspecs([...paths])],undefined,env)');
    expect(body).not.toMatch(/"HEAD"\s*,\s*"--"/);
  });

  it("Undo Commit: GitService.uncommit takes the commit checked, and every caller gives it", () => {
    const calls: string[] = [];
    for (const file of extensionFiles()) {
      const source = parse(file);
      walk(source, (node) => {
        if (ts.isCallExpression(node) && calledName(node) === "uncommit" && ts.isPropertyAccessExpression(node.expression)) {
          calls.push(`${file}: ${code(source, node.getStart(source), node.getEnd())}`);
        }
      });
    }
    expect(calls.length).toBeGreaterThanOrEqual(2);
    for (const call of calls) expect(call, call).toMatch(/\.uncommit\(head\)$/);
  });
});

describe("D26 records by path: no prototype, or a Map; a record from elsewhere read by its own entries", () => {
  const FILES = [
    "git/GitService.ts",
    "providers/CommitPanelProvider.ts",
    "providers/MergeConflictsPanels.ts",
    "providers/applyPatch.ts",
    "git/ChangelistManager.ts",
    "git/ShelfManager.ts",
    "webview/commit-panel/index.tsx",
  ];
  /** A key that is a file path (by its name). */
  const PATH_KEY = /^(?:.*\.)?(?:filePath|viewPath|view|relative|path|file|fsPath|absolute|oldPath|newPath|target)$/;
  const isRecordType = (type: ts.TypeNode | undefined): boolean => !!type && /^(?:Readonly<)?Record<string,/.test(type.getText().replace(/\s+/g, ""));
  const isEmptyObject = (expression: ts.Expression | undefined): boolean => {
    let current = expression;
    while (current && (ts.isAsExpression(current) || ts.isParenthesizedExpression(current) || ts.isSatisfiesExpression(current))) current = current.expression;
    return !!current && ts.isObjectLiteralExpression(current) && current.properties.length === 0;
  };

  /** The names a file keeps records in: made as `{}` (plain), or given (a parameter typed Record<string, …>). */
  function records(source: ts.SourceFile) {
    const plain = new Set<string>();
    const given = new Set<string>();
    walk(source, (node) => {
      if ((ts.isVariableDeclaration(node) || ts.isPropertyDeclaration(node) || ts.isPropertyAssignment(node)) && ts.isIdentifier(node.name)) {
        const initializer = node.initializer;
        const typed = (ts.isVariableDeclaration(node) || ts.isPropertyDeclaration(node)) ? isRecordType(node.type) : false;
        const cast = initializer && ts.isAsExpression(initializer) && isRecordType(initializer.type);
        if (isEmptyObject(initializer) && (typed || cast)) plain.add(node.name.text);
      }
      if (ts.isParameter(node) && ts.isIdentifier(node.name)) {
        const type = node.type && ts.isUnionTypeNode(node.type) ? node.type.types.find((member) => isRecordType(member)) : node.type;
        if (isRecordType(type)) {
          if (isEmptyObject(node.initializer)) plain.add(node.name.text);
          else given.add(node.name.text);
        }
      }
      // Assigned `{}` later (state.clInclusion = {}).
      if (ts.isBinaryExpression(node) && node.operatorToken.kind === ts.SyntaxKind.EqualsToken && isEmptyObject(node.right)) {
        const target = node.left;
        const name = ts.isPropertyAccessExpression(target) ? target.name.text : ts.isIdentifier(target) ? target.text : undefined;
        if (name) plain.add(`=${name}`);
      }
    });
    return { plain, given };
  }

  /** Element accesses `record[pathKey]` of the file's records. */
  function pathAccesses(file: string) {
    const source = parse(file);
    const { plain, given } = records(source);
    const findings: string[] = [];
    let accesses = 0;
    walk(source, (node) => {
      if (!ts.isElementAccessExpression(node)) return;
      const key = node.argumentExpression;
      if (ts.isStringLiteralLike(key) || ts.isNumericLiteral(key)) return;
      if (!PATH_KEY.test(key.getText().replace(/\s+/g, ""))) return;
      const object = node.expression;
      const name = ts.isPropertyAccessExpression(object) ? object.name.text : ts.isIdentifier(object) ? object.text : undefined;
      if (!name) return;
      const isPlain = plain.has(name) || plain.has(`=${name}`);
      if (!isPlain && !given.has(name)) return;
      accesses++;
      const write = ts.isBinaryExpression(node.parent) && node.parent.left === node;
      if (isPlain) findings.push(`${file} line ${lineOf(source, node)}: ${node.getText()} — a record made as {} (use pathRecord / Object.create(null) or a Map)${write ? " (written)" : ""}`);
      else findings.push(`${file} line ${lineOf(source, node)}: ${node.getText()} — a record from elsewhere read by key (use ownEntry)`);
    });
    return { findings, accesses };
  }

  it("the scan sees records by path (a self-check on code made for it)", () => {
    const sample = ts.createSourceFile("sample.ts", [
      "function f(changelists: Record<string, string[]> | undefined, filePath: string) {",
      "  const partial: Record<string, number> = {};",
      "  partial[filePath] = 1;",
      "  return changelists?.[filePath];",
      "}",
    ].join("\n"), ts.ScriptTarget.Latest, true);
    const { plain, given } = records(sample);
    expect([...plain]).toEqual(["partial"]);
    expect([...given]).toEqual(["changelists"]);
  });

  it("no record by path made as {} is read or written by a path; no record from elsewhere is read by a path except through ownEntry", () => {
    const findings = FILES.flatMap((file) => pathAccesses(file).findings);
    expect(findings).toEqual([]);
  });

  it("no `record[key] ??= …` / `||=` on a plain object anywhere in the extension or its views", () => {
    const findings: string[] = [];
    const files = [...extensionFiles(), "webview/commit-panel/index.tsx", "webview/git-log/index.tsx"];
    for (const file of files) {
      const source = parse(file);
      walk(source, (node) => {
        if (!ts.isBinaryExpression(node)) return;
        if (![ts.SyntaxKind.QuestionQuestionEqualsToken, ts.SyntaxKind.BarBarEqualsToken].includes(node.operatorToken.kind)) return;
        if (!ts.isElementAccessExpression(node.left)) return;
        const key = node.left.argumentExpression;
        if (ts.isStringLiteralLike(key) || ts.isNumericLiteral(key)) return;
        findings.push(`${file} line ${lineOf(source, node)}: ${node.getText().slice(0, 80)}`);
      });
    }
    expect(findings).toEqual([]);
  });

  it("the index entries of a partial commit (IndexSyncState.entries, _indexEntriesOf) are a Map", () => {
    const source = parse("git/GitService.ts");
    const text = withoutComments(source).replace(/\s+/g, "");
    expect(text).toMatch(/exportinterfaceIndexSyncState\{readonlyhead:string;readonlyentries:ReadonlyMap<string,string>;\}/);
    expect(text).toMatch(/privateasync_indexEntriesOf\(paths:readonlystring\[\],env\?:Record<string,string>\):Promise<Map<string,string>>\{constentries=newMap<string,string\[\]>\(\);/);
  });

  it("the stores by path start without a prototype: ChangelistManager's ranges, a shelf's patches, the view's inclusion", () => {
    const manager = withoutComments(parse("git/ChangelistManager.ts")).replace(/\s+/g, "");
    expect(manager).toMatch(/private_ranges:Record<string,ChangelistRangeAssignment\[\]>=pathRecord\(\);/);
    expect(manager).not.toMatch(/this\._ranges=\{\}/);
    const shelf = withoutComments(parse("git/ShelfManager.ts")).replace(/\s+/g, "");
    expect(shelf).toMatch(/return\{\.\.\.entry,patches:pathRecord\(entry\.patches\)\};/);
    const view = withoutComments(parse("webview/commit-panel/index.tsx")).replace(/\s+/g, "");
    expect(view).toMatch(/clInclusion:pathRecord<boolean>\(\),/);
    expect(view).not.toMatch(/state\.clInclusion=\{\}/);
  });

  it("pathRecord has no prototype; ownEntry reads own entries only", async () => {
    const { pathRecord, ownEntry } = await import("../utils/pathRecord");
    const record = pathRecord<number>();
    for (const name of ["constructor", "toString", "__proto__"]) {
      expect(record[name]).toBeUndefined();
      record[name] = 1;
    }
    expect(Object.keys(record)).toEqual(["constructor", "toString", "__proto__"]);
    expect(JSON.parse(JSON.stringify(record))).toEqual(JSON.parse('{"constructor":1,"toString":1,"__proto__":1}'));
    const message = JSON.parse('{"__proto__":["a"],"toString":["b"]}');
    expect(ownEntry(message, "__proto__")).toEqual(["a"]);
    expect(ownEntry(message, "constructor")).toBeUndefined();
    expect(Object.keys(pathRecord(message))).toEqual(["__proto__", "toString"]);
  });
});
