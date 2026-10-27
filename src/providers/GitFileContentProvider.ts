import * as vscode from "vscode";
import * as fs from "fs";
import * as path from "path";
import * as crypto from "crypto";
import { GitServiceManager } from "../git/GitServiceManager";
import { ShelfManager } from "../git/ShelfManager";
import { decodeForDisplay, fileEncoding, isBinaryContent } from "./fileEncoding";
import { bomEncoding } from "../git/contentFidelity";

/**
 * Provides file content at a specific git revision for diff viewing.
 */
export class GitFileContentProvider implements vscode.TextDocumentContentProvider {
  static readonly scheme = "intellij-git";

  /**
   * `label` names the tab like IntelliJ's VcsVirtualFile of a revision
   * ("service.txt (f89c3441)"): the editor title is the path's last segment,
   * so the real path moves to the query.
   */
  static createUri(
    filePath: string,
    ref: string,
    workspaceRoot?: string,
    label?: string,
  ): vscode.Uri {
    const query = new URLSearchParams({ ref });
    if (workspaceRoot) {
      query.set("root", workspaceRoot);
    }
    let uriPath = filePath;
    if (label) {
      query.set("path", filePath);
      uriPath = `${filePath} (${label})`;
    }
    return vscode.Uri.from({
      scheme: GitFileContentProvider.scheme,
      path: uriPath.startsWith("/") ? uriPath : `/${uriPath}`,
      query: query.toString(),
    });
  }

  /** Repository-relative path of an intellij-git URI. */
  static filePath(uri: vscode.Uri): string {
    return new URLSearchParams(uri.query).get("path") ?? uri.path.replace(/^\/+/, "");
  }

  /**
   * Opens a file revision in a tab titled "name (label)". The title hides the
   * file extension from VS Code's language detection, so the language of the
   * real name is applied.
   */
  static async openRevision(filePath: string, ref: string, workspaceRoot: string, label: string): Promise<vscode.TextDocument> {
    const document = await vscode.workspace.openTextDocument(GitFileContentProvider.createUri(filePath, ref, workspaceRoot, label));
    if (document.languageId !== "plaintext") return document;
    const probe = await vscode.workspace.openTextDocument(GitFileContentProvider.createUri(filePath, "__empty__", workspaceRoot));
    return probe.languageId === "plaintext" ? document : vscode.languages.setTextDocumentLanguage(document, probe.languageId);
  }

  /** Content computed in memory (the patched side of an Apply Patch preview): ref "__virtual__:<key>". */
  static readonly virtualContent = new Map<string, string>();

  private readonly _onDidChange = new vscode.EventEmitter<vscode.Uri>();
  readonly onDidChange = this._onDidChange.event;

  constructor(private readonly _gitServiceManager: GitServiceManager) {}

  refresh(): void {
    for (const document of vscode.workspace.textDocuments) {
      if (document.uri.scheme !== GitFileContentProvider.scheme) continue;
      const ref = new URLSearchParams(document.uri.query).get("ref") || "HEAD";
      if (ref !== "__empty__" && !/^(?:[0-9a-f]{40}|[0-9a-f]{64})$/i.test(ref)) {
        this._onDidChange.fire(document.uri);
      }
    }
  }

  dispose(): void {
    this._onDidChange.dispose();
  }

  async provideTextDocumentContent(uri: vscode.Uri): Promise<string> {
    const content = await this._content(uri);
    // DiffContentFactoryImpl.isBinaryContent / FileSizeLimit: binary or too
    // large content goes to the binary viewer, never decoded as text.
    if (!isBinaryText(content)) {
      GitFileContentProvider.binaryContent.delete(uri.toString());
      return content;
    }
    const size = Buffer.byteLength(content, "utf8");
    // A Git side is compared by its blob id (its bytes), never by the text decoded from them:
    // decoding turns different invalid UTF-8 bytes into the same replacement character.
    const blob = await this._blobId(uri).catch(() => undefined);
    GitFileContentProvider.binaryContent.set(uri.toString(), { size, digest: blob ? `blob:${blob}` : `text:${digestOf(content)}` });
    return binaryPlaceholder(size);
  }

  /**
   * Binary sides read by the provider: their size and a digest for "identical / different" —
   * "blob:<id>" for Git content, "text:<sha1>" for content only known as text (shelf, virtual).
   */
  static readonly binaryContent = new Map<string, { size: number; digest: string }>();

  /** The Git blob of a revision, index or conflict-stage side; undefined for other sides. */
  private async _blobId(uri: vscode.Uri): Promise<string | undefined> {
    const filePath = GitFileContentProvider.filePath(uri);
    const params = new URLSearchParams(uri.query);
    const ref = params.get("ref") || "HEAD";
    const stage = /^__stage([123])__$/.exec(ref);
    const spec = ref === "__index__" ? `:${filePath}` : stage ? `:${stage[1]}:${filePath}` : ref.startsWith("__") ? undefined : `${ref}:${filePath}`;
    if (!spec) return undefined;
    const workspaceRoot = params.get("root") || undefined;
    const gitService = workspaceRoot
      ? this._gitServiceManager.getGitServiceByRoot(workspaceRoot)
      : this._gitServiceManager.getGitService();
    // I5: no `--end-of-options` (rev-parse has it only since Git 2.30): safeRev names a ref that
    // starts with "-" by its full name.
    const oid = (await gitService.git(["rev-parse", "--verify", "--quiet", await gitService.safeRev(spec)])).trim();
    return /^[0-9a-f]{40,64}$/.test(oid) ? oid : undefined;
  }

  private async _content(uri: vscode.Uri): Promise<string> {
    const filePath = GitFileContentProvider.filePath(uri);
    const params = new URLSearchParams(uri.query);
    const ref = params.get("ref") || "HEAD";
    if (ref === "__empty__") return "";
    const workspaceRoot = params.get("root") || undefined;
    const gitService = workspaceRoot
      ? this._gitServiceManager.getGitServiceByRoot(workspaceRoot)
      : this._gitServiceManager.getGitService();

    try {
      const virtual = /^__virtual__:(.+)$/.exec(ref);
      if (virtual) return GitFileContentProvider.virtualContent.get(virtual[1]) ?? "";
      // GitSubmoduleContentRevision: a submodule's side is the commit it is at.
      if (ref === "__submodule_head__") {
        const submodule = this._gitServiceManager.getGitServiceByRoot(path.join(gitService.workspaceRoot, filePath));
        return (await submodule.git(["rev-parse", "HEAD"])).trim();
      }
      if (
        !ref.startsWith("__shelf_") && !ref.startsWith("__stage") && gitService.workspaceRoot &&
        isDirectory(path.join(gitService.workspaceRoot, filePath))
      ) {
        return await gitService.getGitlinkHash(ref, filePath);
      }
      // Git's versions of the file are decoded as the file is (its document's encoding, files.encoding):
      // the change markers compare the editor's lines with these, and stage what they show.
      const decoded = async (spec: string) => {
        const bytes = await gitService.getFileBytes(spec);
        let encoding: string | undefined;
        try {
          encoding = await fileEncoding(vscode.Uri.file(path.join(gitService.workspaceRoot, filePath)));
          return await decodeForDisplay(bytes, encoding);
        } catch {
          // Text by its byte order mark or the file's UTF-16 encoding (isBinaryContent, as the working
          // file's side is judged): decoded by Node then, never taken as binary for its NUL bytes.
          const utf16 = bomEncoding(bytes) ?? encoding;
          if (!isBinaryContent(bytes, encoding) && (utf16 === "utf16le" || utf16 === "utf16be")) {
            const text = new TextDecoder(utf16 === "utf16le" ? "utf-16le" : "utf-16be").decode(bytes);
            return text.replace(/^\uFEFF/, "");
          }
          // Binary content (VS Code decodes text only): shown as such below.
          return bytes.toString("utf8");
        }
      };
      if (ref === "__index__") {
        return await decoded(`:${filePath}`);
      }
      // A shelved file: "__shelf_before__:<id>" / "__shelf_after__:<id>".
      const shelf = /^__shelf_(before|after)__:(.+)$/.exec(ref);
      if (shelf) {
        const versions = await new ShelfManager(gitService, gitService.workspaceRoot).getFileVersions(shelf[2], filePath);
        return shelf[1] === "before" ? versions.before : versions.after;
      }
      const conflictStage = /^__stage([123])__$/.exec(ref);
      if (conflictStage) {
        return await decoded(`:${conflictStage[1]}:${filePath}`);
      }
      return await decoded(`${ref}:${filePath}`);
    } catch (error) {
      // A missing side is normal for additions/deletions, and a conflicted
      // file has no stage-0 index entry. Other Git failures (invalid revision,
      // permissions, timeout) must not look like an empty file in the diff
      // editor. GitService runs these reads untranslated so this text matches.
      const message = error instanceof Error ? error.message : String(error);
      if (/fatal: path [\s\S]+(?:does not exist|exists on disk, but not in|is in the index, but not at stage)/i.test(message)) return "";
      throw error;
    }
  }
}

/** A submodule's working tree (lstat: a symbolic link to a directory is a link entry, not a gitlink). */
function isDirectory(filePath: string): boolean {
  try {
    return fs.lstatSync(filePath).isDirectory();
  } catch {
    return false;
  }
}

/** FileSizeLimit content-loading limit (idea.max.content.load.filesize, 20 MB). */
const CONTENT_LOAD_LIMIT = 20 * 1000 * 1024;

/** Git's buffer_is_binary: a NUL among the first 8000 bytes; or over the content-loading limit. */
export function isBinaryText(content: string): boolean {
  return content.length > CONTENT_LOAD_LIMIT || content.slice(0, 8000).includes("\0");
}

function digestOf(content: string): string {
  return crypto.createHash("sha1").update(content).digest("hex");
}

/**
 * The Git blob id of these bytes (`git hash-object --no-filters`), comparable with a revision's
 * blob: SHA-1, or SHA-256 in a repository of that object format (`extensions.objectFormat`).
 */
export function gitBlobId(bytes: Buffer, format: "sha1" | "sha256" = "sha1"): string {
  return crypto.createHash(format).update(`blob ${bytes.length}\0`).update(bytes).digest("hex");
}

/** The object format a "blob:<id>" digest was made with: a SHA-256 id has 64 hex digits, a SHA-1 id 40. */
function blobFormat(digest: string | undefined): "sha1" | "sha256" {
  return /^blob:[0-9a-f]{64}$/.test(digest ?? "") ? "sha256" : "sha1";
}

function binaryPlaceholder(size: number): string {
  return `Binary file (${size.toLocaleString("en-US")} bytes)\n`;
}

async function binarySide(uri: vscode.Uri): Promise<{ binary: boolean; digest?: string; bytes?: Buffer }> {
  if (uri.scheme === GitFileContentProvider.scheme) {
    if (new URLSearchParams(uri.query).get("ref") === "__empty__") return { binary: false, digest: "" };
    await vscode.workspace.openTextDocument(uri);
    const info = GitFileContentProvider.binaryContent.get(uri.toString());
    return info ? { binary: true, digest: info.digest } : { binary: false };
  }
  if (uri.scheme !== "file") return { binary: false };
  let bytes: Buffer;
  try {
    const stat = fs.statSync(uri.fsPath);
    if (!stat.isFile()) return { binary: false };
    if (stat.size > CONTENT_LOAD_LIMIT) return { binary: true };
    bytes = fs.readFileSync(uri.fsPath);
  } catch {
    // A deleted working file is the empty side.
    return { binary: false, digest: "" };
  }
  // The file's bytes are hashed as a Git blob once the other side is known (executeDiff). Text in
  // UTF-16 (its byte order mark, or the encoding set for the file) has NUL bytes and is text.
  return isBinaryContent(bytes, await fileEncoding(uri).catch(() => undefined)) ? { binary: true, bytes } : { binary: false };
}

/**
 * `vscode.diff`, except that a binary pair is not decoded as text: like
 * TwosideBinaryDiffViewer it only reports "Files contents are different /
 * identical" (binary.diff.contents.are.*.message.text).
 */
export async function executeDiff(left: vscode.Uri, right: vscode.Uri, title?: string, ...rest: unknown[]): Promise<unknown> {
  try {
    const [a, b] = await Promise.all([binarySide(left), binarySide(right)]);
    // A working file is hashed as a Git blob with the algorithm of the Git side it is compared
    // with: the blob id Git gave that side is SHA-256 in a SHA-256 repository, so equal files match.
    if (a.bytes) a.digest = `blob:${gitBlobId(a.bytes, blobFormat(b.digest))}`;
    if (b.bytes) b.digest = `blob:${gitBlobId(b.bytes, blobFormat(a.digest))}`;
    if (a.binary || b.binary) {
      const identical = a.digest !== undefined && a.digest === b.digest;
      const message = identical ? "Files contents are identical" : "Files contents are different";
      void vscode.window.showInformationMessage(title ? `${title}: ${message}` : message);
      return undefined;
    }
  } catch {
    // The check is best-effort; the diff editor reports real read errors.
  }
  return vscode.commands.executeCommand("vscode.diff", left, right, title, ...rest);
}
