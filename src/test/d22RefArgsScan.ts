/**
 * D22-C I5: a source scan of every Git command line the extension builds.
 *
 * Git reads any argument that starts with "-" as an option. A ref, a branch or tag name or a
 * typed revision given to Git as a positional argument must therefore be one of:
 *  - passed through `safeRev`/`safeRevs` (refArgs: rewritten to its full ref name when it starts
 *    with "-"), or a variable assigned only from them;
 *  - an object id Git printed (the output of rev-parse --verify, rev-list, merge-base,
 *    commit-tree, write-tree, hash-object, `stash create`), or a value checked against a hash
 *    pattern (`if (!/^[0-9a-f]…$/.test(x)) throw`);
 *  - after a `--` (the paths of log/diff/checkout…, or the plain positional arguments of the
 *    commands whose `--` only ends the options: branch, tag, push, fetch, merge, rebase, …);
 *  - the value of an option that takes one (`-m <msg>`, `--onto <rev>`: VALUE_OPTIONS), or
 *    attached to an option (`--format=${x}`);
 *  - a template whose fixed text in front cannot start an option (`refs/heads/${b}`, `:${path}`),
 *    or a constant (a string literal type).
 * A path must come after `--` (a `:(literal)` pathspec before it is a finding too).
 * Every other non-constant argument is a finding, unless the test allows it with its reason.
 */
import * as fs from "fs";
import * as path from "path";
import ts from "typescript";

export interface ArgFinding {
  file: string;
  line: number;
  /** The enclosing method or function. */
  where: string;
  command: string;
  /** The argument's source text. */
  arg: string;
  /** Why it is acceptable, or "VIOLATION". */
  verdict: string;
}

export interface CallSite {
  file: string;
  line: number;
  where: string;
  command: string;
  text: string;
  args: ArgFinding[];
}

const GIT_METHODS = new Set(["git", "gitAllowNonZero", "gitBuffer", "gitBufferAllowNonZero", "_gitWithInput", "_runGit", "_runGitBuffer"]);
/** Methods of GitService that only forward their `args` parameter to the runner. */
const FORWARDERS = new Set(["git", "gitAllowNonZero", "gitBuffer", "gitBufferAllowNonZero", "_runGit", "_runGitBuffer", "_gitWithInput"]);
/** safeRev/safeRevs (refArgs), and nonOption, which refuses a value that starts with "-". */
const SAFE_CALLS = new Set(["safeRev", "safeRevs", "nonOption"]);
/** Helpers whose result is options, `:(literal)` pathspecs or full ref names (refs/…). */
const ARRAY_HELPERS: Record<string, "options" | "paths" | "refs"> = { fetchTagsArgs: "options", literalPathspecs: "paths", refCandidates: "refs" };

/** Commands whose output (as this code reads it) is object ids. */
function printsObjectIds(command: string, literals: string[]): boolean {
  switch (command) {
    case "rev-parse":
      return !literals.some((arg) => /^--(abbrev-ref|symbolic|symbolic-full-name|show-|git-dir|git-common-dir|absolute-git-dir|is-|local-env-vars|resolve-git-dir|sq|parseopt)/.test(arg));
    case "rev-list":
    case "commit-tree":
    case "write-tree":
    case "hash-object":
      return true;
    case "merge-base":
      return !literals.includes("--is-ancestor");
    case "stash":
      return literals.includes("create");
    default:
      return false;
  }
}

/** Commands whose `--` only ends the options (parse-options without PARSE_OPT_KEEP_DASHDASH). */
export const GIT_DASHDASH_ENDS_OPTIONS = new Set(["branch", "tag", "push", "fetch", "merge", "rebase", "worktree", "clone", "init", "merge-base", "remote", "pull", "ls-remote", "submodule", "cherry"]);

/** Options that take the next argument as their value (parse-options consumes it whatever it starts with). */
const GLOBAL_VALUE_OPTIONS = new Set(["-C", "-c", "--git-dir", "--work-tree"]);
export const VALUE_OPTIONS: Record<string, string[]> = {
  commit: ["-m", "-F", "-C", "-c", "--author", "--date", "--cleanup", "-t", "--fixup", "--squash", "--reuse-message"],
  merge: ["-m", "-F", "-s", "-X"],
  tag: ["-m", "-F"],
  stash: ["-m"],
  branch: ["-u", "--contains", "--merged", "--no-merged", "--points-at"],
  checkout: ["-b", "-B", "--orphan"],
  rebase: ["--onto", "-s", "-X", "-x", "--exec"],
  log: ["-n", "--max-count", "--author", "--grep", "--skip"],
  reflog: ["-n", "--max-count", "--grep-reflog"],
  "rev-list": ["-n", "--max-count"],
  blame: ["-L", "--contents", "-S"],
  "for-each-ref": ["--format", "--contains", "--merged", "--no-merged", "--points-at", "--sort", "--count"],
  clone: ["--depth", "-b", "--branch", "-o", "--origin"],
  worktree: ["-b", "-B"],
  "cherry-pick": ["-m", "-X", "-s"],
  revert: ["-m", "-X"],
  push: ["-o", "--push-option"],
  fetch: ["--depth"],
  "commit-tree": ["-p", "-m", "-F"],
  "update-index": ["--cacheinfo"],
  "update-ref": ["-m"],
  "merge-file": ["-L"],
};

function exprText(node: ts.Node, sf: ts.SourceFile): string {
  return node.getText(sf).replace(/\s+/g, " ");
}

function enclosingFunction(node: ts.Node): ts.FunctionLikeDeclaration | undefined {
  let current: ts.Node | undefined = node.parent;
  while (current) {
    if (ts.isFunctionLike(current) && (current as ts.FunctionLikeDeclaration).body) return current as ts.FunctionLikeDeclaration;
    current = current.parent;
  }
  return undefined;
}

function outermostFunction(node: ts.Node): ts.FunctionLikeDeclaration | undefined {
  let found: ts.FunctionLikeDeclaration | undefined;
  let current: ts.Node | undefined = node.parent;
  while (current) {
    if ((ts.isMethodDeclaration(current) || ts.isFunctionDeclaration(current) || ts.isConstructorDeclaration(current)) && current.body) return current;
    if (ts.isFunctionLike(current) && (current as ts.FunctionLikeDeclaration).body) found = current as ts.FunctionLikeDeclaration;
    current = current.parent;
  }
  return found;
}

function functionName(fn: ts.FunctionLikeDeclaration | undefined, sf: ts.SourceFile): string {
  if (!fn) return "<module>";
  if (fn.name) return fn.name.getText(sf);
  let current: ts.Node | undefined = fn.parent;
  while (current) {
    if (ts.isVariableDeclaration(current) && ts.isIdentifier(current.name)) return current.name.text;
    if (ts.isPropertyAssignment(current)) return current.name.getText(sf);
    current = current.parent;
  }
  return "<fn>";
}

/** `await x`, `(x)`, `x!`, `x as T` → x. */
function unwrap(node: ts.Expression): ts.Expression {
  for (;;) {
    if (ts.isAwaitExpression(node) || ts.isParenthesizedExpression(node) || ts.isNonNullExpression(node) || ts.isAsExpression(node)) {
      node = node.expression;
    } else {
      return node;
    }
  }
}

function calleeName(call: ts.CallExpression): string | undefined {
  const callee = call.expression;
  if (ts.isIdentifier(callee)) return callee.text;
  if (ts.isPropertyAccessExpression(callee)) return callee.name.text;
  return undefined;
}

interface Scope {
  sf: ts.SourceFile;
  fn: ts.FunctionLikeDeclaration | undefined;
  checker: ts.TypeChecker;
  /** The position of the Git call: a parameter's sanitizing must come before it. */
  at: number;
}

type Assignment = ts.Expression | { parameter: true } | { none: true } | { elementOf: ts.Expression };

function scopeRoot(scope: Scope): ts.Node {
  return scope.fn ?? scope.sf;
}

const assignmentCache = new Map<ts.Node, Map<string, Assignment[]>>();
const guardCache = new Map<ts.Node, Map<string, boolean>>();
const verdictCache = new Map<string, string | undefined>();

function cached<T>(cache: Map<ts.Node, Map<string, T>>, node: ts.Node, key: string, compute: () => T): T {
  let byKey = cache.get(node);
  if (!byKey) cache.set(node, (byKey = new Map()));
  if (!byKey.has(key)) byKey.set(key, compute());
  return byKey.get(key)!;
}

/** Every assignment of `name` visible in the function: its parameters, declarations, `name = …`, `for (const name of …)`, `[name] = …`. */
function assignmentsOf(name: string, scope: Scope): Assignment[] {
  return cached(assignmentCache, scope.fn ?? scope.sf, name, () => computeAssignmentsOf(name, scope));
}

function computeAssignmentsOf(name: string, scope: Scope): Assignment[] {
  const result: Assignment[] = [];
  const visitFn = (fn: ts.FunctionLikeDeclaration | undefined) => {
    if (!fn) return;
    for (const parameter of fn.parameters) if (ts.isIdentifier(parameter.name) && parameter.name.text === name) result.push({ parameter: true });
  };
  // Parameters of the function and of the functions around it (closures).
  let fn: ts.Node | undefined = scope.fn;
  while (fn) {
    if (ts.isFunctionLike(fn)) visitFn(fn as ts.FunctionLikeDeclaration);
    fn = fn.parent;
  }
  const root = outermostFunction(scope.fn ?? scope.sf) ?? scopeRoot(scope);
  const visit = (node: ts.Node) => {
    if (ts.isVariableDeclaration(node)) {
      if (ts.isIdentifier(node.name) && node.name.text === name) {
        if (ts.isForOfStatement(node.parent.parent) && node.parent.parent.initializer === node.parent) result.push({ elementOf: node.parent.parent.expression });
        else result.push(node.initializer ?? { none: true });
      } else if (ts.isArrayBindingPattern(node.name) && node.initializer &&
        node.name.elements.some((element) => ts.isBindingElement(element) && ts.isIdentifier(element.name) && element.name.text === name)) {
        result.push({ elementOf: node.initializer });
      }
    }
    if (ts.isBinaryExpression(node) && node.operatorToken.kind === ts.SyntaxKind.EqualsToken) {
      if (ts.isIdentifier(node.left) && node.left.text === name) result.push(node.right);
      if (ts.isArrayLiteralExpression(node.left) && node.left.elements.some((element) => ts.isIdentifier(element) && element.text === name)) result.push({ elementOf: node.right });
    }
    ts.forEachChild(node, visit);
  };
  ts.forEachChild(root, visit);
  return result;
}

/** `param = await this.safeRev(param)` as a statement of the function body before the call. */
function sanitizedParameter(name: string, scope: Scope): boolean {
  let fn: ts.Node | undefined = scope.fn;
  while (fn) {
    if (ts.isFunctionLike(fn) && (fn as ts.FunctionLikeDeclaration).body && ts.isBlock((fn as ts.FunctionLikeDeclaration).body!)) {
      const body = (fn as ts.FunctionLikeDeclaration).body as ts.Block;
      for (const statement of body.statements) {
        if (statement.getStart() > scope.at) break;
        if (!ts.isExpressionStatement(statement) || !ts.isBinaryExpression(statement.expression)) continue;
        const assignment = statement.expression;
        if (assignment.operatorToken.kind !== ts.SyntaxKind.EqualsToken || !isSafeCall(assignment.right)) continue;
        if (ts.isIdentifier(assignment.left) && assignment.left.text === name) return true;
        if (ts.isArrayLiteralExpression(assignment.left) && assignment.left.elements.some((element) => ts.isIdentifier(element) && element.text === name)) return true;
      }
    }
    fn = fn.parent;
  }
  return false;
}

/** `if (!/^[0-9a-f]…$/i.test(name)) throw …` in the function. */
function hashGuarded(name: string, scope: Scope): boolean {
  return cached(guardCache, outermostFunction(scope.fn ?? scope.sf) ?? scopeRoot(scope), name, () => computeHashGuarded(name, scope));
}

function computeHashGuarded(name: string, scope: Scope): boolean {
  let found = false;
  const visit = (node: ts.Node) => {
    if (found) return;
    if (ts.isIfStatement(node)) {
      const condition = node.expression;
      if (ts.isPrefixUnaryExpression(condition) && condition.operator === ts.SyntaxKind.ExclamationToken && ts.isCallExpression(condition.operand)) {
        const call = condition.operand;
        if (ts.isPropertyAccessExpression(call.expression) && call.expression.name.text === "test" &&
            ts.isRegularExpressionLiteral(call.expression.expression) && /^\/\^\[(0-9a-f|a-f0-9)\]/i.test(call.expression.expression.text) &&
            call.arguments[0] && exprText(call.arguments[0], scope.sf) === name) {
          const then = node.thenStatement;
          const leaves = (statement: ts.Statement) => ts.isThrowStatement(statement) || ts.isReturnStatement(statement) || ts.isContinueStatement(statement);
          if (leaves(then) || (ts.isBlock(then) && then.statements.some(leaves))) found = true;
        }
      }
    }
    ts.forEachChild(node, visit);
  };
  visit(outermostFunction(scope.fn ?? scope.sf) ?? scopeRoot(scope));
  return found;
}

function isSafeCall(node: ts.Expression): boolean {
  const inner = unwrap(node);
  if (!ts.isCallExpression(inner)) return false;
  const name = calleeName(inner);
  return !!name && SAFE_CALLS.has(name);
}

/** An expression that reads object ids from a Git call (`(await this.git(["rev-parse", …])).trim()`, `.split(…)[0]`…). */
function isObjectIdOutput(node: ts.Expression, scope: Scope, depth: number): boolean {
  let current = unwrap(node);
  for (let i = 0; i < 8; i++) {
    if (ts.isCallExpression(current)) {
      const name = calleeName(current);
      if (name && GIT_METHODS.has(name) && current.arguments[0]) {
        const { elements, unresolved } = argumentElements(current.arguments[0], scope, depth + 1);
        if (unresolved) return false;
        const literals = elements.filter((element) => !element.spread).map((element) => literalValue(element.node)).filter((value): value is string => value !== undefined);
        const command = literals.find((value) => !value.startsWith("-")) ?? "";
        return printsObjectIds(command, literals);
      }
      if (ts.isPropertyAccessExpression(current.expression) && ["trim", "split", "slice", "filter", "map", "trimEnd", "replace", "catch", "then"].includes(current.expression.name.text)) {
        current = unwrap(current.expression.expression);
        continue;
      }
      // A method of the class whose every result is an object id (`_resolveRef`, `_recommit`).
      if (ts.isPropertyAccessExpression(current.expression) && current.expression.expression.kind === ts.SyntaxKind.ThisKeyword && depth < 16) {
        const method = methodNamed(current, current.expression.name.text);
        if (!method) return false;
        const inner: Scope = { ...scope, fn: method, at: method.getEnd() };
        const returned = returnedExpressions(method);
        return returned.length > 0 && returned.every((expression) => {
          const value = unwrap(expression);
          if (value.kind === ts.SyntaxKind.NullKeyword || (ts.isIdentifier(value) && value.text === "undefined")) return true;
          if (ts.isBinaryExpression(value) && [ts.SyntaxKind.BarBarToken, ts.SyntaxKind.QuestionQuestionToken].includes(value.operatorToken.kind)) {
            const right = unwrap(value.right);
            return isObjectIdOutput(value.left, inner, depth + 1) && (ts.isIdentifier(right) && right.text === "undefined");
          }
          return isObjectIdOutput(value, inner, depth + 1);
        });
      }
      return false;
    }
    if (ts.isElementAccessExpression(current) || ts.isPropertyAccessExpression(current)) {
      const base = unwrap(current.expression);
      if (ts.isIdentifier(base)) return identifierVerdict(base, scope, depth + 1) !== undefined;
      current = base;
      continue;
    }
    if (ts.isIdentifier(current)) return identifierVerdict(current, scope, depth + 1) !== undefined;
    return false;
  }
  return false;
}

/** Why an identifier is safe as a positional argument, or undefined. */
function identifierVerdict(node: ts.Identifier, scope: Scope, depth = 0): string | undefined {
  if (depth > 20) return undefined;
  const key = `${scope.sf.fileName}:${(scope.fn ?? scope.sf).pos}:${scope.at}:${node.text}`;
  if (verdictCache.has(key)) return verdictCache.get(key);
  verdictCache.set(key, undefined); // a cycle (x = f(x)) is not a proof
  const verdict = computeIdentifierVerdict(node, scope, depth);
  verdictCache.set(key, verdict);
  return verdict;
}

function computeIdentifierVerdict(node: ts.Identifier, scope: Scope, depth: number): string | undefined {
  if (hashGuarded(node.text, scope)) return "checked hash";
  const assignments = assignmentsOf(node.text, scope);
  if (assignments.length === 0) return undefined;
  const verdicts: string[] = [];
  for (const value of assignments) {
    if ("parameter" in value) {
      if (sanitizedParameter(node.text, scope)) continue;
      return undefined;
    }
    if ("none" in value) continue;
    const expression = "elementOf" in value ? value.elementOf : value;
    const verdict = expressionVerdict(expression, scope, depth + 1);
    if (!verdict) return undefined;
    verdicts.push(verdict);
  }
  if (sanitizedParameter(node.text, scope)) verdicts.push("sanitized parameter");
  return verdicts.length > 0 ? [...new Set(verdicts)].join(", ") : undefined;
}

/** Why the value of an expression is safe as a positional argument, or undefined. */
function expressionVerdict(node: ts.Expression, scope: Scope, depth = 0): string | undefined {
  const inner = unwrap(node);
  if (isSafeCall(inner)) return "safeRev";
  if (inner.kind === ts.SyntaxKind.NullKeyword || (ts.isIdentifier(inner) && inner.text === "undefined")) return "nothing";
  // A constant (an option or not) is the extension's own text, not a name from elsewhere.
  if (ts.isStringLiteral(inner) || ts.isNoSubstitutionTemplateLiteral(inner)) return "constant";
  if (ts.isArrayLiteralExpression(inner)) {
    const all = inner.elements.map((element) => ts.isSpreadElement(element) ? expressionVerdict(element.expression, scope, depth + 1) : expressionVerdict(element as ts.Expression, scope, depth + 1));
    return all.every(Boolean) ? "array of safe values" : undefined;
  }
  if (ts.isConditionalExpression(inner)) {
    const a = expressionVerdict(inner.whenTrue, scope, depth + 1);
    const b = expressionVerdict(inner.whenFalse, scope, depth + 1);
    return a && b ? `${a} / ${b}` : undefined;
  }
  if (ts.isBinaryExpression(inner) && [ts.SyntaxKind.BarBarToken, ts.SyntaxKind.QuestionQuestionToken].includes(inner.operatorToken.kind)) {
    const a = expressionVerdict(inner.left, scope, depth + 1);
    const b = expressionVerdict(inner.right, scope, depth + 1);
    return a && b ? `${a} / ${b}` : undefined;
  }
  if (ts.isTemplateExpression(inner)) {
    if (inner.head.text) return inner.head.text.startsWith("-") ? undefined : `fixed prefix "${inner.head.text}"`;
    return expressionVerdict(inner.templateSpans[0].expression, scope, depth + 1) ? "safe prefix" : undefined;
  }
  if (ts.isIdentifier(inner)) {
    const verdict = identifierVerdict(inner, scope, depth + 1);
    if (verdict) return verdict;
  } else if (isObjectIdOutput(inner, scope, depth)) {
    return "object id from Git";
  }
  const constant = constantType(inner, scope);
  if (constant) return `constant (${constant.join("|")})`;
  return undefined;
}

/** An array whose elements have a string-literal (union) type: constants chosen from a fixed set. */
function constantArrayType(node: ts.Expression, scope: Scope): string[] | undefined {
  let type: ts.Type;
  try {
    type = scope.checker.getTypeAtLocation(node);
  } catch {
    return undefined;
  }
  const element = type.getNumberIndexType();
  if (!element) return undefined;
  const parts = element.isUnion() ? element.types : [element];
  const values: string[] = [];
  for (const part of parts) {
    if (part.isStringLiteral()) values.push(part.value);
    else return undefined;
  }
  return values.length > 0 ? values : undefined;
}

/** A string-literal (union) type: a constant chosen from a fixed set. */
function constantType(node: ts.Expression, scope: Scope): string[] | undefined {
  let type: ts.Type;
  try {
    type = scope.checker.getTypeAtLocation(node);
  } catch {
    return undefined;
  }
  const parts = type.isUnion() ? type.types : [type];
  const values: string[] = [];
  for (const part of parts) {
    if (part.isStringLiteral()) values.push(part.value);
    else if (part.flags & ts.TypeFlags.Undefined) continue;
    else return undefined;
  }
  return values.length > 0 ? values : undefined;
}

interface Element {
  node: ts.Expression;
  spread: boolean;
  scope: Scope;
}

function methodNamed(from: ts.Node, name: string): ts.MethodDeclaration | undefined {
  let current: ts.Node | undefined = from;
  while (current && !ts.isClassLike(current)) current = current.parent;
  if (!current) return undefined;
  return (current as ts.ClassLikeDeclaration).members.find((member): member is ts.MethodDeclaration =>
    ts.isMethodDeclaration(member) && !!member.body && member.name.getText() === name);
}

function returnedExpressions(fn: ts.FunctionLikeDeclaration): ts.Expression[] {
  if (!fn.body) return [];
  if (!ts.isBlock(fn.body)) return [fn.body as ts.Expression];
  const result: ts.Expression[] = [];
  const visit = (node: ts.Node) => {
    if (ts.isFunctionLike(node)) return;
    if (ts.isReturnStatement(node) && node.expression) result.push(node.expression);
    ts.forEachChild(node, visit);
  };
  ts.forEachChild(fn.body, visit);
  return result;
}

/** The elements of an argument array: an array literal, a local array with its pushes, a helper's result. */
function argumentElements(expr: ts.Expression, scope: Scope, depth = 0): { elements: Element[]; unresolved?: string } {
  const node = unwrap(expr);
  const of = (elements: readonly ts.Expression[]) => elements.map((element) =>
    ts.isSpreadElement(element) ? { node: element.expression, spread: true, scope } : { node: element, spread: false, scope });
  if (depth > 24) return { elements: [], unresolved: exprText(node, scope.sf) };
  if (ts.isArrayLiteralExpression(node)) return { elements: of(node.elements) };
  if (ts.isConditionalExpression(node)) {
    const a = argumentElements(node.whenTrue, scope, depth + 1);
    const b = argumentElements(node.whenFalse, scope, depth + 1);
    return { elements: [...a.elements, ...b.elements], unresolved: a.unresolved ?? b.unresolved };
  }
  if (ts.isIdentifier(node)) {
    const assignments = assignmentsOf(node.text, scope);
    if (assignments.some((value) => "parameter" in value)) return { elements: [], unresolved: `parameter ${node.text}` };
    const elements: Element[] = [];
    for (const value of assignments) {
      if ("none" in value || "parameter" in value || "elementOf" in value) continue;
      const resolved = argumentElements(value, scope, depth + 1);
      if (resolved.unresolved) return resolved;
      elements.push(...resolved.elements);
    }
    // args.push(…) / args.unshift(…) in the same function.
    const visit = (child: ts.Node) => {
      if (ts.isCallExpression(child) && ts.isPropertyAccessExpression(child.expression) &&
          ts.isIdentifier(child.expression.expression) && child.expression.expression.text === node.text &&
          ["push", "unshift"].includes(child.expression.name.text)) {
        elements.push(...of(child.arguments));
      }
      ts.forEachChild(child, visit);
    };
    ts.forEachChild(outermostFunction(scope.fn ?? scope.sf) ?? scopeRoot(scope), visit);
    return { elements };
  }
  if (ts.isPropertyAccessExpression(node)) {
    // `base.args` of `const base = this._patchBaseArgs(…)`: the property of the returned object literals.
    const base = unwrap(node.expression);
    const sources: Array<{ expression: ts.Expression; scope: Scope }> = [];
    if (ts.isIdentifier(base)) {
      for (const value of assignmentsOf(base.text, scope)) if (!("parameter" in value) && !("none" in value) && !("elementOf" in value)) sources.push({ expression: value, scope });
    } else {
      sources.push({ expression: base, scope });
    }
    const elements: Element[] = [];
    for (const source of sources) {
      const objects = objectLiterals(source.expression, source.scope);
      if (!objects) return { elements: [], unresolved: exprText(node, scope.sf) };
      for (const object of objects) {
        const property = object.literal.properties.find((p): p is ts.PropertyAssignment => ts.isPropertyAssignment(p) && p.name.getText() === node.name.text);
        if (!property) return { elements: [], unresolved: exprText(node, scope.sf) };
        const resolved = argumentElements(property.initializer, object.scope, depth + 1);
        if (resolved.unresolved) return resolved;
        elements.push(...resolved.elements);
      }
    }
    return { elements };
  }
  if (ts.isCallExpression(node)) {
    const name = calleeName(node);
    if (ts.isPropertyAccessExpression(node.expression) && ["filter", "slice", "concat"].includes(node.expression.name.text)) {
      const base = argumentElements(node.expression.expression, scope, depth + 1);
      if (node.expression.name.text === "concat") {
        for (const argument of node.arguments) {
          const more = argumentElements(argument, scope, depth + 1);
          base.elements.push(...more.elements);
          base.unresolved ??= more.unresolved;
        }
      }
      return base;
    }
    if (ts.isPropertyAccessExpression(node.expression) && ["flatMap", "map"].includes(node.expression.name.text) &&
        node.arguments[0] && (ts.isArrowFunction(node.arguments[0]) || ts.isFunctionExpression(node.arguments[0]))) {
      const callback = node.arguments[0];
      const inner: Scope = { ...scope, fn: callback, at: callback.getStart() };
      const elements: Element[] = [];
      for (const returned of returnedExpressions(callback)) {
        if (node.expression.name.text === "map") {
          elements.push({ node: returned, spread: false, scope: inner });
          continue;
        }
        const resolved = argumentElements(returned, inner, depth + 1);
        if (resolved.unresolved) return resolved;
        elements.push(...resolved.elements);
      }
      return { elements };
    }
    if (ts.isPropertyAccessExpression(node.expression) && node.expression.expression.kind === ts.SyntaxKind.ThisKeyword && name) {
      const method = methodNamed(node, name);
      if (method) {
        const inner: Scope = { ...scope, fn: method, at: method.getEnd() };
        const elements: Element[] = [];
        for (const returned of returnedExpressions(method)) {
          const resolved = argumentElements(returned, inner, depth + 1);
          if (resolved.unresolved) return resolved;
          elements.push(...resolved.elements);
        }
        return { elements };
      }
    }
  }
  return { elements: [], unresolved: exprText(node, scope.sf) };
}

function objectLiterals(expression: ts.Expression, scope: Scope): Array<{ literal: ts.ObjectLiteralExpression; scope: Scope }> | undefined {
  const node = unwrap(expression);
  if (ts.isObjectLiteralExpression(node)) return [{ literal: node, scope }];
  if (ts.isCallExpression(node) && ts.isPropertyAccessExpression(node.expression) && node.expression.expression.kind === ts.SyntaxKind.ThisKeyword) {
    const method = methodNamed(node, node.expression.name.text);
    if (!method) return undefined;
    const inner: Scope = { ...scope, fn: method, at: method.getEnd() };
    const result: Array<{ literal: ts.ObjectLiteralExpression; scope: Scope }> = [];
    for (const returned of returnedExpressions(method)) {
      const objects = objectLiterals(returned, inner);
      if (!objects) return undefined;
      result.push(...objects);
    }
    return result;
  }
  return undefined;
}

function literalValue(node: ts.Expression): string | undefined {
  const inner = unwrap(node);
  if (ts.isStringLiteral(inner) || ts.isNoSubstitutionTemplateLiteral(inner)) return inner.text;
  return undefined;
}

interface Position {
  command: string;
  afterDashDash: boolean;
  previous: string | undefined;
}

function valueOptionsOf(position: Position): Set<string> {
  return position.command ? new Set(VALUE_OPTIONS[position.command] ?? []) : GLOBAL_VALUE_OPTIONS;
}

/** Classifies the elements in order (`--` and the command are tracked across nested arrays). */
function classifyElements(elements: Element[], position: Position, sink: (arg: string, verdict: string, scope: Scope) => void, depth = 0): void {
  for (const element of elements) {
    const { node, spread, scope } = element;
    const literal = literalValue(node);
    if (literal === "--end-of-options" && !spread) {
      // Not before Git 2.24 (GitVersion.MIN is 2.17), not in rev-parse before 2.30, and misread by
      // checkout, reset and blame even in 2.39: refArgs uses full ref names instead.
      sink("--end-of-options", "VIOLATION (--end-of-options: use safeRev)", scope);
      continue;
    }
    if (literal !== undefined && !spread) {
      if (!position.command && !literal.startsWith("-") && !(position.previous && GLOBAL_VALUE_OPTIONS.has(position.previous))) position.command = literal;
      if (literal === "--") position.afterDashDash = true;
      position.previous = literal;
      continue;
    }
    const inner = unwrap(node);
    if (spread) {
      if (ts.isCallExpression(inner)) {
        const name = calleeName(inner);
        if (name && SAFE_CALLS.has(name)) {
          sink(exprText(node, scope.sf), position.afterDashDash ? "after --" : "safeRevs", scope);
          position.previous = undefined;
          continue;
        }
        if (name && ARRAY_HELPERS[name]) {
          const kind = ARRAY_HELPERS[name];
          sink(exprText(node, scope.sf), kind === "paths" ? (position.afterDashDash ? "paths after --" : "VIOLATION (paths before --)") : `${kind} (${name})`, scope);
          position.previous = undefined;
          continue;
        }
      }
      if (position.afterDashDash) {
        sink(exprText(node, scope.sf), "after --", scope);
        continue;
      }
      const constants = constantArrayType(inner, scope);
      if (constants) {
        sink(exprText(node, scope.sf), `constants (${constants.join("|")})`, scope);
        position.previous = undefined;
        continue;
      }
      const verdict = expressionVerdict(inner, scope);
      if (verdict) {
        sink(exprText(node, scope.sf), verdict, scope);
        position.previous = undefined;
        continue;
      }
      const nested = depth < 6 ? argumentElements(inner, scope) : { elements: [], unresolved: "too deep" };
      if (!nested.unresolved) {
        classifyElements(nested.elements, position, sink, depth + 1);
        continue;
      }
      sink(exprText(node, scope.sf), "VIOLATION", scope);
      position.previous = undefined;
      continue;
    }
    let verdict: string;
    if (position.afterDashDash) verdict = "after --";
    else if (position.previous && valueOptionsOf(position).has(position.previous)) verdict = `value of ${position.previous}`;
    else if (ts.isTemplateExpression(inner) && inner.head.text.startsWith("-")) verdict = "attached to an option";
    else verdict = expressionVerdict(inner, scope) ?? "VIOLATION";
    sink(exprText(node, scope.sf), verdict, scope);
    position.previous = undefined;
  }
}

/**
 * Module functions that only hand one of their parameters to a Git runner (updateProject's
 * `git(service, args)`): their calls are Git command lines too. Name → index of that parameter.
 */
function findForwarders(sf: ts.SourceFile): Map<string, number> {
  const forwarders = new Map<string, number>();
  const visit = (node: ts.Node) => {
    let name: string | undefined;
    let fn: ts.FunctionLikeDeclaration | undefined;
    if (ts.isVariableDeclaration(node) && ts.isIdentifier(node.name) && node.initializer && (ts.isArrowFunction(node.initializer) || ts.isFunctionExpression(node.initializer))) {
      name = node.name.text;
      fn = node.initializer;
    } else if (ts.isFunctionDeclaration(node) && node.name && node.body) {
      name = node.name.text;
      fn = node;
    }
    if (name && fn?.body) {
      const parameters = fn.parameters.map((parameter) => (ts.isIdentifier(parameter.name) ? parameter.name.text : ""));
      const scan = (child: ts.Node) => {
        if (ts.isCallExpression(child)) {
          const callee = calleeName(child);
          const first = child.arguments[0];
          if (callee && GIT_METHODS.has(callee) && ts.isPropertyAccessExpression(child.expression) && first && ts.isIdentifier(first) && parameters.includes(first.text)) {
            forwarders.set(name!, parameters.indexOf(first.text));
          }
        }
        ts.forEachChild(child, scan);
      };
      scan(fn.body);
    }
    ts.forEachChild(node, visit);
  };
  visit(sf);
  return forwarders;
}

function gitArgsOf(call: ts.CallExpression, sf: ts.SourceFile, forwarders: Map<string, number>): ts.Expression | undefined {
  const name = calleeName(call);
  if (!name) return undefined;
  if (ts.isIdentifier(call.expression) && forwarders.has(name)) return call.arguments[forwarders.get(name)!];
  if (GIT_METHODS.has(name) && ts.isPropertyAccessExpression(call.expression)) return call.arguments[0];
  if (["execFileAsync", "execFile", "execFileSync"].includes(name) && call.arguments[0] && /gitExecutable\(\)/.test(call.arguments[0].getText(sf))) {
    return call.arguments[1];
  }
  return undefined;
}

function sourceFiles(root: string): string[] {
  const out: string[] = [];
  const walk = (dir: string) => {
    for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
      const full = path.join(dir, entry.name);
      if (entry.isDirectory()) {
        if (entry.name === "test" || entry.name === "webview") continue;
        walk(full);
      } else if (entry.name.endsWith(".ts") && !entry.name.endsWith(".d.ts")) {
        out.push(full);
      }
    }
  };
  walk(root);
  return out.sort();
}

/** Scans every Git command line under `srcRoot` (src/, without tests and webviews). */
export function scanGitCommandLines(srcRoot: string): CallSite[] {
  assignmentCache.clear();
  guardCache.clear();
  verdictCache.clear();
  const files = sourceFiles(srcRoot);
  const program = ts.createProgram(files, {
    target: ts.ScriptTarget.ES2020,
    module: ts.ModuleKind.CommonJS,
    strict: true,
    esModuleInterop: true,
    skipLibCheck: true,
    noEmit: true,
    types: ["node"],
    baseUrl: path.dirname(srcRoot),
    paths: { "@/*": ["src/*"] },
  });
  const checker = program.getTypeChecker();
  const sites: CallSite[] = [];
  for (const file of files) {
    const sf = program.getSourceFile(file);
    if (!sf) continue;
    const relative = path.relative(path.dirname(srcRoot), file).split(path.sep).join("/");
    const forwarders = findForwarders(sf);
    const visit = (node: ts.Node) => {
      if (ts.isCallExpression(node)) {
        const argsExpr = gitArgsOf(node, sf, forwarders);
        if (argsExpr) {
          const fn = enclosingFunction(node);
          const outer = outermostFunction(node);
          const where = functionName(outer, sf);
          const scope: Scope = { sf, fn, checker, at: node.getStart(sf) };
          const line = sf.getLineAndCharacterOfPosition(node.getStart(sf)).line + 1;
          const args: ArgFinding[] = [];
          const resolved = argumentElements(argsExpr, scope);
          const forwarded = resolved.unresolved?.startsWith("parameter ") &&
            ((outer && ts.isMethodDeclaration(outer) && FORWARDERS.has(where)) || forwarders.has(functionName(fn, sf)));
          const position: Position = { command: "", afterDashDash: false, previous: undefined };
          if (forwarded) {
            position.command = "<forwarded>";
          } else if (resolved.unresolved) {
            args.push({ file: relative, line, where, command: "?", arg: resolved.unresolved, verdict: "VIOLATION (unresolved argument list)" });
          } else {
            classifyElements(resolved.elements, position, (arg, verdict) => args.push({ file: relative, line, where, command: "", arg, verdict }));
            for (const finding of args) finding.command = position.command;
          }
          sites.push({ file: relative, line, where, command: position.command, text: exprText(argsExpr, sf).slice(0, 240), args });
        }
      }
      ts.forEachChild(node, visit);
    };
    visit(sf);
  }
  return sites;
}

export function isViolation(finding: ArgFinding): boolean {
  return finding.verdict.startsWith("VIOLATION");
}
