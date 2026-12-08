import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { execFileSync } from "child_process";
import * as fs from "fs";
import * as os from "os";
import * as path from "path";
import * as patchFiles from "../git/patchFiles";

// D20 #7: a patch keeps the files' bytes from Git's output to the patch file and back to
// `git apply`: Latin-1 text, UTF-8 text, CRLF lines, binary files, a last line without a
// newline. Every flow is checked byte for byte: Create Patch (local changes, one commit,
// several commits), Copy Patch to Clipboard, Shelf (shelve, unshelve, its patch, Show Diff),
// Apply Patch (file, clipboard, three-way fallback), Revert/Cherry-Pick Selected Changes and
// line staging.

const writeText = vi.fn();
const readText = vi.fn();
const showInformationMessage = vi.fn();
const showErrorMessage = vi.fn();
const showWarningMessage = vi.fn();

vi.mock("vscode", () => ({
  window: { showInformationMessage, showErrorMessage, showWarningMessage, showInputBox: vi.fn(), showOpenDialog: vi.fn(), showSaveDialog: vi.fn(), withProgress: async (_o: unknown, task: () => unknown) => task() },
  commands: { executeCommand: vi.fn() },
  workspace: { getConfiguration: () => ({ get: (_key: string, fallback?: unknown) => fallback }), textDocuments: [] },
  env: { clipboard: { writeText, readText }, openExternal: vi.fn() },
  Uri: {
    file: (fsPath: string) => ({ fsPath, toString: () => fsPath }),
    from: (parts: any) => ({ ...parts, toString: () => `${parts.scheme}:${parts.path}?${parts.query}` }),
    joinPath: (...parts: Array<{ fsPath?: string } | string>) => ({
      fsPath: parts.map((part) => (typeof part === "string" ? part : (part.fsPath ?? ""))).join("/"),
    }),
  },
  ViewColumn: { Beside: -2 },
  ProgressLocation: { Notification: 15 },
  EventEmitter: class { event = () => ({ dispose() {} }); fire() {} dispose() {} },
}));

const env = { ...process.env, GIT_CONFIG_GLOBAL: "/dev/null", GIT_CONFIG_NOSYSTEM: "1", GIT_EDITOR: ":" };
const git = (cwd: string, args: string[], input?: Buffer) => execFileSync("git", args, { cwd, env, input, maxBuffer: 64 * 1024 * 1024 });

/** Contents whose bytes a UTF-8 decoding would change (Latin-1) or that are easy to lose (CR, NUL, no final newline). */
const CONTENTS: Record<string, Buffer> = {
  "latin1.txt": Buffer.from("caf\xe9\nna\xefve\nline 3\nline 4\n", "latin1"),
  "utf8.txt": Buffer.from("中文 é\n二\nline 3\nline 4\n", "utf8"),
  "crlf.txt": Buffer.from("one\r\ntwo\r\nthree\r\nfour\r\n"),
  "binary.bin": Buffer.from([0, 1, 2, 0xff, 0xfe, 0x0a, 0, 0xe9]),
  "noeol.txt": Buffer.from("first\nlast without newline \xe9", "latin1"),
};
/** The local change of each file: its bytes changed in the same encoding. */
const CHANGED: Record<string, Buffer> = {
  "latin1.txt": Buffer.from("caf\xe9 cr\xe8me\nna\xefve\nline 3\nline 4\nadded \xe0 la fin\n", "latin1"),
  "utf8.txt": Buffer.from("中文 é 改\n二\nline 3\nline 4\n新增\n", "utf8"),
  "crlf.txt": Buffer.from("one\r\nTWO\r\nthree\r\nfour\r\nfive\r\n"),
  "binary.bin": Buffer.from([0, 1, 3, 0xff, 0xfe, 0x0a, 0, 0xe8, 0x80]),
  "noeol.txt": Buffer.from("first\nlast without newline \xe8", "latin1"),
};
/** New, unversioned files. */
const NEW_FILES: Record<string, Buffer> = {
  "new-latin1.txt": Buffer.from("\xe9t\xe9\n", "latin1"),
  "new-crlf.txt": Buffer.from("a\r\nb\r\n"),
  "new-binary.bin": Buffer.from([0, 0xc3, 0x28, 0xff]),
  "new-noeol.txt": Buffer.from("no newline \xe9", "latin1"),
};

let root: string;
let source: string;
let target: string;

function repo(dir: string, files: Record<string, Buffer>): string {
  fs.mkdirSync(dir, { recursive: true });
  git(dir, ["init", "-q"]);
  git(dir, ["config", "user.name", "T"]);
  git(dir, ["config", "user.email", "t@e.com"]);
  git(dir, ["config", "core.autocrlf", "false"]);
  for (const [name, content] of Object.entries(files)) fs.writeFileSync(path.join(dir, name), content);
  git(dir, ["add", "-A"]);
  git(dir, ["commit", "-qm", "base"]);
  return dir;
}
const clone = (from: string, name: string) => {
  const dir = path.join(root, name);
  git(root, ["clone", "-q", "-c", "core.autocrlf=false", "-c", "user.name=T", "-c", "user.email=t@e.com", from, dir]);
  return dir;
};
const bytes = (dir: string, name: string) => fs.readFileSync(path.join(dir, name));
function expectFiles(dir: string, expected: Record<string, Buffer>, label: string): void {
  for (const [name, content] of Object.entries(expected)) {
    expect(bytes(dir, name).toString("hex"), `${label}: ${name}`).toBe(content.toString("hex"));
  }
}
const changeSource = () => {
  for (const [name, content] of Object.entries(CHANGED)) fs.writeFileSync(path.join(source, name), content);
  for (const [name, content] of Object.entries(NEW_FILES)) fs.writeFileSync(path.join(source, name), content);
};

async function commitPanel(dir: string) {
  const { GitService } = await import("../git/GitService");
  const { CommitPanelProvider } = await import("../providers/CommitPanelProvider");
  const service = new GitService(dir);
  const provider = new CommitPanelProvider({ fsPath: "/extension" } as any, service);
  const posted: any[] = [];
  (provider as any)._postMessage = (message: any) => posted.push(message);
  (provider as any)._view = { webview: { postMessage: (message: any) => posted.push(message) } };
  (provider as any)._webviewReady = true;
  const send = (message: any) => (provider as any)._handleMessage(message);
  return { provider, service, posted, send };
}

/** Apply Patch dialog → OK with every listed file (ApplyPatchAction: the file's bytes, or the clipboard's text). */
async function applyThroughDialog(dir: string, content: Buffer | string): Promise<string[]> {
  const { provider, posted, send } = await commitPanel(dir);
  await provider.showApplyPatchDialog(content as any);
  const dialog = posted.filter((message) => message.type === "apply-patch-dialog").at(-1);
  const paths = dialog.files.map((file: any) => file.path);
  await send({ type: "apply-patch-ok", paths });
  return paths;
}

beforeEach(() => {
  vi.clearAllMocks();
  root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "d20-bytes-")));
  source = repo(path.join(root, "source"), CONTENTS);
  target = clone(source, "target");
});
afterEach(() => fs.rmSync(root, { recursive: true, force: true }));

describe("Create Patch of local changes → patch file → Apply Patch", () => {
  for (const mode of ["unstaged", "staged", "mixed"] as const) {
    it(`${mode}: the patch file holds Git's bytes and applies byte for byte`, async () => {
      changeSource();
      if (mode !== "unstaged") git(source, ["add", "-A"]);
      const { send } = await commitPanel(source);
      const file = path.join(root, `${mode}.patch`);
      const filePaths = [...Object.keys(CHANGED), ...Object.keys(NEW_FILES)];
      await send({ type: "create-local-patch", filePaths, staged: mode === "staged", mixed: mode === "mixed", toClipboard: false, file, basePath: source, reverse: false, encoding: "UTF-8" });
      expect(showErrorMessage).not.toHaveBeenCalled();
      const patch = fs.readFileSync(file);
      // The Latin-1 byte é (e9) is in the patch as it is, not as U+FFFD (ef bf bd).
      expect(patch.includes(Buffer.from("+caf\xe9 cr\xe8me\n", "latin1"))).toBe(true);
      expect(patch.includes(Buffer.from([0xef, 0xbf, 0xbd]))).toBe(false);
      expect(patch.includes(Buffer.from("+TWO\r\n"))).toBe(true);
      const applied = await applyThroughDialog(target, patch);
      expect(applied.sort()).toEqual(filePaths.sort());
      expect(showErrorMessage).not.toHaveBeenCalled();
      expectFiles(target, { ...CHANGED, ...NEW_FILES }, mode);
    });
  }

  it("Reverse patch takes the changes back byte for byte", async () => {
    changeSource();
    const { send } = await commitPanel(source);
    const file = path.join(root, "reverse.patch");
    await send({ type: "create-local-patch", filePaths: Object.keys(CHANGED), toClipboard: false, file, basePath: source, reverse: true, encoding: "UTF-8" });
    const changed = clone(source, "changed");
    for (const [name, content] of Object.entries(CHANGED)) fs.writeFileSync(path.join(changed, name), content);
    await applyThroughDialog(changed, fs.readFileSync(file));
    expectFiles(changed, CONTENTS, "reverse");
  });

  it("Copy Patch to Clipboard: UTF-8, CRLF and binary files come back exactly; Latin-1 lines are copied as Latin-1 text", async () => {
    changeSource();
    const { send } = await commitPanel(source);
    // The clipboard holds text: Apply Patch from Clipboard gets UTF-8, CRLF and binary files back exactly.
    const exact = ["utf8.txt", "crlf.txt", "binary.bin", "new-crlf.txt", "new-binary.bin"];
    await send({ type: "create-patch", filePaths: exact, mixed: true, output: "clipboard" });
    const text: string = writeText.mock.calls.at(-1)![0];
    expect(text).toContain("+中文 é 改\n");
    expect(text).toContain("+TWO\r\n");
    await applyThroughDialog(target, text);
    expectFiles(target, Object.fromEntries(exact.map((name) => [name, { ...CHANGED, ...NEW_FILES }[name]])), "clipboard");
    // Latin-1 lines are copied as their characters (not U+FFFD); pasted back they are UTF-8.
    await send({ type: "create-patch", filePaths: ["latin1.txt"], mixed: true, output: "clipboard" });
    const latin1: string = writeText.mock.calls.at(-1)![0];
    expect(latin1).toContain("+café crème\n");
    expect(latin1).not.toContain("\ufffd");
  });
});

describe("Create Patch of commits (Git Log) → Apply Patch", () => {
  it("one commit and several commits: format-patch bytes are written as they are", async () => {
    changeSource();
    git(source, ["add", "-A"]);
    git(source, ["commit", "-qm", "first \xe9", "--allow-empty"]);
    const first = git(source, ["rev-parse", "HEAD"]).toString().trim();
    fs.writeFileSync(path.join(source, "latin1.txt"), Buffer.concat([CHANGED["latin1.txt"], Buffer.from("second \xe7a\n", "latin1")]));
    fs.writeFileSync(path.join(source, "crlf.txt"), Buffer.concat([CHANGED["crlf.txt"], Buffer.from("six\r\n")]));
    git(source, ["commit", "-qam", "second"]);
    const second = git(source, ["rev-parse", "HEAD"]).toString().trim();
    const { GitService } = await import("../git/GitService");
    const { GitLogPanelProvider } = await import("../providers/GitLogPanelProvider");
    const log: any = Object.create(GitLogPanelProvider.prototype);
    Object.defineProperty(log, "_gitService", { value: new GitService(source) });
    for (const [label, hashes] of [["one", [first]], ["two", [first, second]]] as const) {
      const file = path.join(root, `${label}.patch`);
      await log._createPatchWithOptions({ type: "create-patch-with-options", hashes, toClipboard: false, file, basePath: source, reverse: false, encoding: "UTF-8" });
      expect(showErrorMessage).not.toHaveBeenCalled();
      const patch = fs.readFileSync(file);
      expect(patch.includes(Buffer.from([0xef, 0xbf, 0xbd]))).toBe(false);
      const dir = clone(target, `commits-${label}`);
      await applyThroughDialog(dir, patch);
      expect(showErrorMessage).not.toHaveBeenCalled();
      git(source, ["checkout", "-q", label === "one" ? first : second]);
      expectFiles(dir, Object.fromEntries([...Object.keys(CHANGED), ...Object.keys(NEW_FILES)].map((name) => [name, bytes(source, name)])), label);
      git(source, ["checkout", "-q", "-"]);
    }
  });
});

describe("Apply Patch three-way fallback", () => {
  it("a patch whose context changed locally is merged with the Latin-1 bytes intact", async () => {
    const lines = (change: Record<number, string>) => Buffer.from(Array.from({ length: 10 }, (_, index) => change[index] ?? `l\xefne ${index}`).join("\n") + "\n", "latin1");
    fs.writeFileSync(path.join(source, "latin1.txt"), lines({}));
    git(source, ["commit", "-qam", "ten lines"]);
    const local = clone(source, "three-way");
    fs.writeFileSync(path.join(source, "latin1.txt"), lines({ 5: "patched \xe9\xe8" }));
    const patch = git(source, ["diff"]);
    // A context line of the patch changed locally: git apply refuses, --3way merges.
    fs.writeFileSync(path.join(local, "latin1.txt"), lines({ 3: "local \xe0" }));
    git(local, ["commit", "-qam", "local"]);
    const { applyPatchFiles } = await import("../providers/applyPatch");
    const { GitService } = await import("../git/GitService");
    await expect(applyPatchFiles(new GitService(local), patch, ["latin1.txt"])).resolves.toEqual([]);
    expect(bytes(local, "latin1.txt").toString("hex")).toBe(lines({ 3: "local \xe0", 5: "patched \xe9\xe8" }).toString("hex"));
  });
});

describe("Shelf", () => {
  it("shelve and unshelve restore the bytes; Show Diff applies the patch to bytes; the shelf's patch applies byte for byte", async () => {
    changeSource();
    const { provider, send } = await commitPanel(source);
    const shelved = [...Object.keys(CHANGED), ...Object.keys(NEW_FILES)];
    await send({ type: "shelve-files", filePaths: shelved, name: "Bytes" });
    expect(showErrorMessage).not.toHaveBeenCalled();
    expectFiles(source, CONTENTS, "shelved");
    const manager = (provider as any)._getShelfManager();
    const [entry] = manager.getEntries();
    // Show Diff: both sides as UTF-8 text, the after side computed from the bytes.
    const versions = await manager.getFileVersions(entry.id, "latin1.txt");
    expect(versions).toEqual({ before: CONTENTS["latin1.txt"].toString("utf8"), after: CHANGED["latin1.txt"].toString("utf8") });
    // Create Patch from the shelf → file → Apply Patch elsewhere.
    const file = path.join(root, "shelf.patch");
    await send({ type: "save-shelf-patch", id: entry.id, toClipboard: false, file, reverse: false, encoding: "UTF-8" });
    expect(showErrorMessage).not.toHaveBeenCalled();
    await applyThroughDialog(target, fs.readFileSync(file));
    expectFiles(target, { ...CHANGED, ...NEW_FILES }, "shelf patch");
    // Its reverse patch takes them back.
    const reverse = path.join(root, "shelf-reverse.patch");
    await send({ type: "save-shelf-patch", id: entry.id, toClipboard: false, file: reverse, reverse: true, encoding: "UTF-8" });
    await applyThroughDialog(target, fs.readFileSync(reverse));
    expectFiles(target, CONTENTS, "shelf reverse");
    for (const name of Object.keys(NEW_FILES)) expect(fs.existsSync(path.join(target, name))).toBe(false);
    // Unshelve.
    await send({ type: "unshelve-changes", id: entry.id, removeFromShelf: true });
    expect(showErrorMessage).not.toHaveBeenCalled();
    expectFiles(source, { ...CHANGED, ...NEW_FILES }, "unshelved");
  });

  it("Import Patches keeps a patch file's bytes", async () => {
    changeSource();
    const patch = git(source, ["diff", "--binary"]);
    const file = path.join(root, "imported.patch");
    fs.writeFileSync(file, patch);
    git(source, ["checkout", "--", "."]);
    const { provider } = await commitPanel(source);
    const manager = (provider as any)._getShelfManager();
    const { imported } = manager.importPatches([file]);
    await manager.unshelve(imported[0].id);
    expectFiles(source, CHANGED, "imported");
  });
});

describe("Revert / Cherry-Pick Selected Changes and line staging", () => {
  // ASCII context around a changed Latin-1 line: a patch decoded as UTF-8 still applies, with
  // U+FFFD (ef bf bd) where the Latin-1 byte was.
  const base = Buffer.from("a\nb\nc\nd\ne\nf\ng\n");
  const changed = Buffer.from("a\nb\nc\nd \xe9t\xe9\ne\nf\ng\n", "latin1");

  it("applyCommitChangesToWorkingTree applies a commit's Latin-1 lines byte for byte", async () => {
    fs.writeFileSync(path.join(source, "ascii.txt"), base);
    git(source, ["add", "-A"]);
    git(source, ["commit", "-qm", "ascii"]);
    const parent = git(source, ["rev-parse", "HEAD"]).toString().trim();
    fs.writeFileSync(path.join(source, "ascii.txt"), changed);
    git(source, ["commit", "-qam", "latin-1 change"]);
    const commit = git(source, ["rev-parse", "HEAD"]).toString().trim();
    const { GitService } = await import("../git/GitService");
    const service = new GitService(source);
    // Cherry-Pick Selected Changes onto the parent.
    git(source, ["checkout", "-q", parent]);
    await service.applyCommitChangesToWorkingTree(commit, ["ascii.txt"], false);
    expectFiles(source, { "ascii.txt": changed }, "cherry-pick selected");
    // Revert Selected Changes on the commit.
    git(source, ["checkout", "-q", "-f", commit]);
    await service.applyCommitChangesToWorkingTree(commit, ["ascii.txt"], true);
    expectFiles(source, { "ascii.txt": base }, "revert selected");
  });

  it("stageLines stages a Latin-1 line's bytes", async () => {
    fs.writeFileSync(path.join(source, "ascii.txt"), base);
    git(source, ["add", "-A"]);
    git(source, ["commit", "-qm", "ascii"]);
    fs.writeFileSync(path.join(source, "ascii.txt"), changed);
    const { GitService } = await import("../git/GitService");
    const service = new GitService(source);
    const preview = await service.getWorkingDiff("ascii.txt", false);
    await service.stageLines("ascii.txt", ["0:del:4", "0:add:4"], false, preview);
    expect(git(source, ["show", ":ascii.txt"]).toString("hex")).toBe(changed.toString("hex"));
  });
});

describe("patch file encodings and CRLF patches", () => {
  it("readPatchFiles keeps CRLF content lines; a patch converted to CRLF as a whole still applies", async () => {
    fs.writeFileSync(path.join(source, "crlf.txt"), CHANGED["crlf.txt"]);
    const patch = git(source, ["diff"]);
    const [file] = patchFiles.readPatchFiles(patch);
    expect(file.section.equals(patch)).toBe(true);
    const { applyPatchFiles } = await import("../providers/applyPatch");
    const { GitService } = await import("../git/GitService");
    await applyPatchFiles(new GitService(target), patch, ["crlf.txt"]);
    expectFiles(target, { "crlf.txt": CHANGED["crlf.txt"] }, "crlf");
    // An LF file's patch whose lines were all converted to CRLF (an editor, a mail client).
    git(target, ["checkout", "--", "."]);
    fs.writeFileSync(path.join(source, "utf8.txt"), CHANGED["utf8.txt"]);
    const converted = Buffer.from(git(source, ["diff", "--", "utf8.txt"]).toString("latin1").replace(/\n/g, "\r\n"), "latin1");
    await applyPatchFiles(new GitService(target), converted, ["utf8.txt"]);
    expectFiles(target, { "utf8.txt": CHANGED["utf8.txt"] }, "converted");
  });

  it("Encoding ISO-8859-1 / UTF-16LE re-encode the text; UTF-8 writes Git's bytes", () => {
    const patch = Buffer.concat([Buffer.from("+caf\xe9\n", "latin1"), Buffer.from("+中é\n", "utf8")]);
    expect(patchFiles.encodePatchFile(patch, "UTF-8").equals(patch)).toBe(true);
    expect(patchFiles.encodePatchFile(patch, "ISO-8859-1").equals(Buffer.from("+caf\xe9\n+?\xe9\n", "latin1"))).toBe(true);
    expect(patchFiles.encodePatchFile(patch, "UTF-16LE").toString("utf16le")).toBe("+café\n+中é\n");
  });
});
