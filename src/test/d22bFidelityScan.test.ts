import { describe, expect, it } from "vitest";
import * as fs from "node:fs";
import * as path from "node:path";
import * as ts from "typescript";

// D22-B invariant I4, checked on the source (TypeScript's syntax tree), not by running it.
//
// Design: the content an index / blob / working-tree writer takes is FaithfulBytes (a whole
// version) or FaithfulPatch (git/contentFidelity.ts). Both are brands only that module makes —
// from bytes read as they are (verbatim), or from text encoded back with its own encoding and
// checked byte for byte (decodeLossless, encodeEditedLines, encodeLossless, checkedEncoding,
// encodeTextSync) — and at run time a registry the writers check (assertFaithful). So:
//   1. every writer's content parameter has a Faithful type, and its body checks it;
//   2. the Git commands that write blobs or index entries (hash-object, update-index --cacheinfo,
//      apply) run only in the functions listed here, each with why its content keeps its bytes;
//   3. nothing outside contentFidelity.ts makes the brand by a type assertion;
//   4. the brand's makers are called only where listed, and verbatim bytes are never made from text;
//   5. the functions that make content for the writers read no version as UTF-8 text;
//   6. TypeScript itself refuses UTF-8 text (or bytes made from it) given to a writer.
// A new writer, a new caller or a new Git command that writes content makes this test fail until
// it is added here with its reason.

const SRC = path.resolve(__dirname, "..");
const relative = (file: string) => path.relative(SRC, file).split(path.sep).join("/");

function sourceFiles(dir = SRC): string[] {
  const files: string[] = [];
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) {
      if (full !== path.join(SRC, "test")) files.push(...sourceFiles(full));
    } else if (/\.tsx?$/.test(entry.name) && !entry.name.endsWith(".d.ts")) files.push(full);
  }
  return files;
}

const parsed = new Map<string, ts.SourceFile>();
function parse(file: string): ts.SourceFile {
  let source = parsed.get(file);
  if (!source) {
    source = ts.createSourceFile(file, fs.readFileSync(file, "utf8"), ts.ScriptTarget.ES2020, true, file.endsWith(".tsx") ? ts.ScriptKind.TSX : ts.ScriptKind.TS);
    parsed.set(file, source);
  }
  return source;
}

function walk(node: ts.Node, visit: (node: ts.Node) => void): void {
  visit(node);
  node.forEachChild((child) => walk(child, visit));
}

/** "Class.method", "function" or "outer > inner" of the declaration a node is in ("<module>" outside any). */
function enclosing(node: ts.Node): string {
  const names: string[] = [];
  for (let current: ts.Node | undefined = node.parent; current; current = current.parent) {
    let name: string | undefined;
    if ((ts.isMethodDeclaration(current) || ts.isFunctionDeclaration(current) || ts.isPropertyDeclaration(current) || ts.isMethodSignature(current)) && current.name) {
      name = current.name.getText();
      const owner = current.parent;
      if ((ts.isClassDeclaration(owner) || ts.isInterfaceDeclaration(owner)) && owner.name) name = `${owner.name.text}.${name}`;
    } else if (ts.isVariableDeclaration(current) && (current.initializer && (ts.isArrowFunction(current.initializer) || ts.isFunctionExpression(current.initializer)))) {
      name = current.name.getText();
    } else if (ts.isPropertyAssignment(current) && (ts.isArrowFunction(current.initializer) || ts.isFunctionExpression(current.initializer))) {
      name = current.name.getText();
    }
    if (name) names.unshift(name);
  }
  return names.length > 0 ? names.join(" > ") : "<module>";
}

/** The function-like declarations named `name` ("Class.method" or "function") in a file. */
function declarations(file: string, name: string): ts.SignatureDeclaration[] {
  const found: ts.SignatureDeclaration[] = [];
  walk(parse(file), (node) => {
    if ((ts.isMethodDeclaration(node) || ts.isFunctionDeclaration(node) || ts.isMethodSignature(node)) && node.name) {
      const owner = node.parent;
      const full = (ts.isClassDeclaration(owner) || ts.isInterfaceDeclaration(owner)) && owner.name ? `${owner.name.text}.${node.name.getText()}` : node.name.getText();
      if (full === name) found.push(node);
    }
  });
  return found;
}

const callee = (call: ts.CallExpression) => (ts.isPropertyAccessExpression(call.expression) ? call.expression.name.text : ts.isIdentifier(call.expression) ? call.expression.text : call.expression.getText());

const file = (name: string) => path.join(SRC, name);

/** 1. The writers: their content parameter and the check of it in their body. */
const WRITERS: Array<{ file: string; name: string; param: number; type: RegExp; checks: RegExp }> = [
  { file: "git/GitService.ts", name: "GitService.writeIndexContent", param: 1, type: /^FaithfulBytes$/, checks: /assertFaithful\(content/ },
  { file: "git/GitService.ts", name: "GitService._writeBlob", param: 1, type: /^FaithfulBytes$/, checks: /assertFaithful\(content/ },
  { file: "git/GitService.ts", name: "GitService._commitPartialChanges", param: 2, type: /^Record<string, FaithfulBytes>$/, checks: /assertFaithful\(content/ },
  { file: "git/GitService.ts", name: "GitService._applyPatch", param: 0, type: /^FaithfulPatch$/, checks: /assertFaithful\(patch/ },
  { file: "git/GitService.ts", name: "GitService.stageHunk", param: 0, type: /^FaithfulPatch$/, checks: /this\._applyPatch\(patch/ },
  { file: "git/GitService.ts", name: "GitService.unstageHunk", param: 0, type: /^FaithfulPatch$/, checks: /this\._applyPatch\(patch/ },
  { file: "git/GitService.ts", name: "GitService.revertHunk", param: 0, type: /^FaithfulPatch$/, checks: /this\._applyPatch\(patch/ },
  { file: "git/GitService.ts", name: "GitService.markConflictResolvedWithContent", param: 1, type: /^FaithfulBytes \| null$/, checks: /assertFaithful\(content/ },
  // D22 integration: the merged bytes are written as they are, through RA's worktreeFs (I2: under the lock).
  { file: "git/GitService.ts", name: "GitService._markConflictResolvedLocked", param: 1, type: /^FaithfulBytes \| null$/, checks: /worktreeFs\.writeFile\(this\._workspaceRoot, target, content\)/ },
  { file: "merge/IterativeMergeSession.ts", name: "MergeSessionBackend.writeResolved", param: 1, type: /^FaithfulBytes \| null$/, checks: /^$/ },
  { file: "git/GitService.ts", name: "GitService.partialPatch", param: 0, type: /^Record<string, FaithfulBytes>$/, checks: /assertFaithful\(content/ },
  { file: "git/GitService.ts", name: "GitService.writeWorktreeFile", param: 1, type: /^FaithfulBytes$/, checks: /assertFaithful\(content/ },
];

/**
 * 2. Where Git writes blobs or index entries, and why what it writes keeps its bytes. Keyed by
 * "file :: enclosing function :: command".
 */
const GIT_WRITES: Record<string, string> = {
  "git/GitService.ts :: GitService._writeBlob :: hash-object": "FaithfulBytes; refused when Git's filters would change them",
  "git/GitService.ts :: GitService.writeIndexContent :: update-index --cacheinfo": "the blob _writeBlob wrote",
  "git/GitService.ts :: GitService._commitPartialChanges :: update-index --cacheinfo": "the blob _writeBlob wrote (temporary index)",
  "git/GitService.ts :: GitService.partialPatch :: update-index --cacheinfo": "the blob _writeBlob wrote (temporary index for the patch)",
  "git/GitService.ts :: GitService._acceptConflictSideLocked :: update-index --cacheinfo": "a submodule's commit id (160000), no content",
  "git/GitService.ts :: GitService.extractSelectedChanges :: update-index --cacheinfo": "entries read from Git (mode, blob id), no content",
  "providers/applyPatch.ts :: restoreIndexEntries :: update-index --cacheinfo": "entries read from Git before (mode, blob id), no content",
  "git/GitService.ts :: GitService._applyPatch :: apply": "FaithfulPatch (Git's bytes)",
  "git/GitService.ts :: GitService.applyPatch :: apply": "the user's patch as given: a file's bytes, or the clipboard's text (D20: text by nature)",
  "git/GitService.ts :: GitService.applyPatchFromFile :: apply": "the user's patch file, by path",
  "git/GitService.ts :: GitService.applyCommitChangesToWorkingTree > apply :: apply": "git diff-tree's bytes (D20)",
  "providers/applyPatch.ts :: applyPatchFiles :: apply": "sections of the user's patch file, as bytes (D20)",
  "git/ShelfManager.ts :: ShelfManager._applyPatchEntry :: apply": "a shelved patch: Git's bytes, base64 when not UTF-8 (D20)",
  "git/ShelfManager.ts :: ShelfManager._unshelve :: apply": "the same shelved bytes, --check only",
};

/** 4. The callers of the brand's makers. */
const MAKERS = ["verbatim", "verbatimPatch", "checkedEncoding", "encodeTextSync", "encodeLossless", "encodeEditedLines"];
const MAKER_CALLS: Record<string, string> = {
  "git/GitService.ts :: GitService.hunkPatch :: verbatimPatch": "a hunk of Git's diff bytes (latin1 byte string)",
  "git/GitService.ts :: GitService.stageLines :: verbatimPatch": "the selected lines' patch built on Git's diff bytes (D20)",
  "merge/IterativeMergeSession.ts :: IterativeMergeSession._writeResolved :: verbatim": "a side as Git has it (raw bytes)",
  "merge/IterativeMergeSession.ts :: encodeMergeResult :: encodeTextSync": "the merged text in the versions' encoding (UTF-8, or latin1 = their bytes)",
  "providers/MergeConflictsPanels.ts :: writeSide :: checkedEncoding": "the window's staged text in the file's encoding, decoded back",
  "providers/CommitPanelProvider.ts :: partialCommitBytes :: encodeEditedLines": "HEAD's bytes with the included ranges' lines of the saved file",
  // D22 integration: the integration split _writeIndex; the bytes are made in _writeIndexBytes (_writeIndex queues it).
  "providers/LineStatusMarkers.ts :: LineStatusMarkers._writeIndexBytes :: encodeEditedLines": "the index's bytes with the staged / unstaged lines",
  "providers/CommitPanelProvider.ts :: CommitPanelProvider._rollbackChangelistPart :: encodeEditedLines": "the file's bytes with the rolled-back ranges' HEAD lines",
};

/** 5. The functions that make content for the writers: no version read as UTF-8 text in them. */
const CONTENT_FUNCTIONS: Array<{ file: string; name: string }> = [
  { file: "providers/CommitPanelProvider.ts", name: "CommitPanelProvider._changesToCommit" },
  { file: "providers/CommitPanelProvider.ts", name: "CommitPanelProvider._currentText" },
  { file: "providers/CommitPanelProvider.ts", name: "CommitPanelProvider._resolveFile" },
  { file: "providers/CommitPanelProvider.ts", name: "CommitPanelProvider._headVersionOf" },
  { file: "providers/CommitPanelProvider.ts", name: "CommitPanelProvider._tabFiles" },
  { file: "providers/CommitPanelProvider.ts", name: "readSavedBytes" },
  { file: "providers/CommitPanelProvider.ts", name: "partialCommitBytes" },
  { file: "providers/CommitPanelProvider.ts", name: "CommitPanelProvider._changelistPart" },
  { file: "providers/CommitPanelProvider.ts", name: "CommitPanelProvider._rollbackChangelistPart" },
  { file: "git/partialChangelists.ts", name: "readHeadVersion" },
  { file: "git/GitService.ts", name: "GitService.hunkPatch" },
  { file: "git/GitService.ts", name: "GitService.stageLines" },
];
const UTF8_TEXT = /getFileFromIndex\(|getFileAtRevision\(|["']utf-?8["']|readFile(?:Sync)?\([^)]*,\s*\{\s*encoding/;

describe("D22-B I4 source scan: index / blob writers take only content that kept its bytes", () => {
  const files = sourceFiles();

  it("1. every writer's content parameter is FaithfulBytes / FaithfulPatch, and its body checks it", () => {
    for (const writer of WRITERS) {
      const [declaration] = declarations(file(writer.file), writer.name);
      expect(declaration, `${writer.file} ${writer.name}`).toBeDefined();
      const parameter = declaration.parameters[writer.param];
      expect(parameter?.type?.getText(), `${writer.name}'s content parameter`).toMatch(writer.type);
      const body = (declaration as ts.FunctionLikeDeclaration).body?.getText() ?? "";
      expect(body, `${writer.name} checks its content`).toMatch(writer.checks);
    }
    const options = parse(file("git/GitService.ts")).statements.find((statement): statement is ts.InterfaceDeclaration => ts.isInterfaceDeclaration(statement) && statement.name.text === "CommitOptions");
    const partial = options?.members.find((member) => member.name?.getText() === "partial") as ts.PropertySignature | undefined;
    expect(partial?.type?.getText(), "CommitOptions.partial").toBe("Record<string, FaithfulBytes>");
  });

  it("2. Git writes blobs and index entries only in the functions listed, each with its reason", () => {
    const found: string[] = [];
    for (const source of files.map(parse)) {
      walk(source, (node) => {
        if (!ts.isArrayLiteralExpression(node) || node.elements.length === 0) return;
        const first = node.elements[0];
        if (!ts.isStringLiteral(first)) return;
        const words = node.elements.filter(ts.isStringLiteral).map((element) => element.text);
        let command: string | undefined;
        if (first.text === "hash-object") command = "hash-object";
        else if (first.text === "update-index" && words.some((word) => word === "--cacheinfo" || word === "--index-info" || word === "--stdin")) command = "update-index --cacheinfo";
        else if (first.text === "update-index" && node.elements.some((element) => /--cacheinfo/.test(element.getText()))) command = "update-index --cacheinfo";
        else if (first.text === "apply" && ts.isCallExpression(node.parent) && /\.git$|\bgit$/.test(node.parent.expression.getText())) command = "apply";
        else if (first.text === "apply" && ts.isVariableDeclaration(node.parent) || first.text === "apply" && ts.isConditionalExpression(node.parent)) command = "apply";
        if (command) found.push(`${relative(source.fileName)} :: ${enclosing(node)} :: ${command}`);
      });
    }
    const unknown = [...new Set(found)].filter((key) => !(key in GIT_WRITES));
    expect(unknown, "Git writes content here: add them to GIT_WRITES with why the bytes are kept").toEqual([]);
    for (const key of Object.keys(GIT_WRITES)) expect(found, `${key} is still where it is listed`).toContain(key);
  });

  it("3. the brand is never made by a type assertion outside contentFidelity.ts", () => {
    const forged: string[] = [];
    for (const source of files.map(parse)) {
      if (relative(source.fileName) === "git/contentFidelity.ts") continue;
      walk(source, (node) => {
        if ((ts.isAsExpression(node) || ts.isTypeAssertionExpression(node)) && /Faithful(Bytes|Patch)/.test(node.type.getText())) forged.push(`${relative(source.fileName)}:${enclosing(node)}: ${node.getText()}`);
        if (ts.isIdentifier(node) && (node.text === "FAITHFUL" || node.text === "blessed" || node.text === "bless")) forged.push(`${relative(source.fileName)}:${enclosing(node)}: ${node.text}`);
      });
    }
    expect(forged).toEqual([]);
  });

  it("4. the brand's makers are called only where listed, and verbatim bytes are never made from text", () => {
    const calls: string[] = [];
    const fromText: string[] = [];
    for (const source of files.map(parse)) {
      if (relative(source.fileName) === "git/contentFidelity.ts") continue;
      walk(source, (node) => {
        if (!ts.isCallExpression(node) || !MAKERS.includes(callee(node))) return;
        calls.push(`${relative(source.fileName)} :: ${enclosing(node).split(" > ").pop()} :: ${callee(node)}`);
        if ((callee(node) === "verbatim" || callee(node) === "verbatimPatch") && /Buffer\.from\((?!fs\.)|\.toString\(|TextEncoder|["']utf-?8["']/.test(node.arguments[0]?.getText() ?? "")) {
          fromText.push(`${relative(source.fileName)}:${enclosing(node)}: ${node.getText()}`);
        }
      });
    }
    expect([...new Set(calls)].filter((key) => !(key in MAKER_CALLS)), "new makers of FaithfulBytes: add them with their reason").toEqual([]);
    for (const key of Object.keys(MAKER_CALLS)) expect(calls, `${key} is still where it is listed`).toContain(key);
    expect(fromText, "verbatim() of bytes made from text").toEqual([]);
  });

  it("5. the functions making content for the writers read no version as UTF-8 text", () => {
    const offending: string[] = [];
    for (const { file: name, name: functionName } of CONTENT_FUNCTIONS) {
      const [declaration] = declarations(file(name), functionName);
      expect(declaration, `${name} ${functionName}`).toBeDefined();
      const body = (declaration as ts.FunctionLikeDeclaration).body!;
      walk(body, (node) => {
        // A UTF-8 view only compared with the webview's text (hunkPatch, stageLines) decides nothing written.
        const compared = ts.isBinaryExpression(node.parent) && [ts.SyntaxKind.EqualsEqualsEqualsToken, ts.SyntaxKind.ExclamationEqualsEqualsToken].includes(node.parent.operatorToken.kind);
        if (ts.isCallExpression(node) && !compared && UTF8_TEXT.test(node.getText().split("\n")[0]) && !ts.isCallExpression(node.parent)) {
          // Only the call itself (not the calls around it).
          const own = node.getText().split("(")[0];
          if (/getFileFromIndex|getFileAtRevision|readFile|toString/.test(own)) offending.push(`${name}:${functionName}: ${node.getText().slice(0, 120)}`);
        }
      });
    }
    // The editor's change markers work on versions decoded with the file's encoding only.
    const markersSource = fs.readFileSync(file("providers/LineStatusMarkers.ts"), "utf8");
    if (/\.getFileFromIndex\(|\.getFileAtRevision\(|buildFilePatch\(/.test(markersSource)) offending.push("providers/LineStatusMarkers.ts reads the index or HEAD as UTF-8 text, or builds a text patch");
    expect(offending).toEqual([]);
  });

  it("6. TypeScript refuses UTF-8 text, or bytes made from it, given to the writers", () => {
    const fixture = path.join(SRC, "test", "__d22b_fixture__.ts");
    const imports = (target: string) => JSON.stringify(path.join(SRC, target).replace(/\.ts$/, ""));
    const lines = [
      `import * as fs from "fs";`,
      `import type { GitService } from ${imports("git/GitService.ts")};`,
      `import { verbatim, verbatimPatch } from ${imports("git/contentFidelity.ts")};`,
      "declare const service: GitService;",
      `export async function bad(): Promise<void> {`,
      `  await service.writeIndexContent("f.txt", fs.readFileSync("f.txt", "utf8"), "absent");`,
      `  await service.writeIndexContent("f.txt", Buffer.from("text"), "absent");`,
      `  await service.stageHunk("diff --git a/f b/f\\n");`,
      `  await service.commit("m", false, false, { partial: { "f.txt": Buffer.from("x") } });`,
      `  await service.markConflictResolvedWithContent("f.txt", Buffer.from("merged"));`,
      `}`,
      `export async function good(): Promise<void> {`,
      `  await service.writeIndexContent("f.txt", verbatim(fs.readFileSync("f.txt")), "absent");`,
      `  await service.stageHunk(verbatimPatch(fs.readFileSync("p.patch")));`,
      `}`,
    ];
    const host = ts.createCompilerHost({});
    const readFile = host.readFile.bind(host);
    host.readFile = (name) => (path.resolve(name) === fixture ? lines.join("\n") : readFile(name));
    const fileExists = host.fileExists.bind(host);
    host.fileExists = (name) => path.resolve(name) === fixture || fileExists(name);
    const program = ts.createProgram([fixture], {
      strict: true, target: ts.ScriptTarget.ES2020, module: ts.ModuleKind.CommonJS, esModuleInterop: true, skipLibCheck: true,
      moduleResolution: ts.ModuleResolutionKind.Node10, noEmit: true, types: ["node", "vscode"], lib: ["lib.es2020.d.ts", "lib.dom.d.ts"],
    }, host);
    const diagnostics = ts.getPreEmitDiagnostics(program).filter((diagnostic) => diagnostic.file && path.resolve(diagnostic.file.fileName) === fixture);
    const byLine = diagnostics.map((diagnostic) => diagnostic.file!.getLineAndCharacterOfPosition(diagnostic.start!).line);
    // Lines 5–9 of the fixture (0-based) are the five writes of text: each refused; good() has none.
    expect([...new Set(byLine)].sort((a, b) => a - b), diagnostics.map((diagnostic) => ts.flattenDiagnosticMessageText(diagnostic.messageText, "\n")).join("\n")).toEqual([5, 6, 7, 8, 9]);
  }, 120_000);
});
