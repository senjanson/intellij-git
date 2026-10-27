import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { execFileSync } from "node:child_process";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { resetState, state, vscodeMock } from "./d22bVscode";

// D24 #6: a diff side is binary by DiffContentFactoryImpl.isBinaryContent (guessCharsetFromContent,
// CharsetToolkit): a byte order mark makes it text in that encoding, and so does a UTF-16 encoding
// set for the file. UTF-16 text has a NUL byte in every ASCII character — that alone does not make
// it binary (it was shown as "Files contents are different" instead of a diff). Real binary content
// keeps the binary handling. Both sides: the working file (executeDiff) and Git's versions
// (GitFileContentProvider).

vi.mock("vscode", async () => (await import("./d22bVscode")).vscodeMock);

let repo: string;
const git = (...args: string[]) => execFileSync("git", args, { cwd: repo, encoding: "utf8" });
const utf16le = (text: string) => Buffer.concat([Buffer.from([0xff, 0xfe]), Buffer.from(text, "utf16le")]);
const utf16be = (text: string) => Buffer.concat([Buffer.from([0xfe, 0xff]), Buffer.from(text, "utf16le").swap16()]);

beforeAll(() => {
  Object.assign(process.env, {
    GIT_CONFIG_GLOBAL: os.devNull, GIT_CONFIG_NOSYSTEM: "1",
    GIT_AUTHOR_NAME: "T", GIT_AUTHOR_EMAIL: "t@example.com", GIT_COMMITTER_NAME: "T", GIT_COMMITTER_EMAIL: "t@example.com",
  });
});

beforeEach(() => {
  resetState();
  repo = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "intellij-git-d24-text-")));
  git("init", "-q", "-b", "main");
  git("config", "commit.gpgsign", "false");
  vscodeMock.commands.executeCommand.mockClear();
});

afterEach(() => {
  fs.rmSync(repo, { recursive: true, force: true });
});

/** executeDiff of the working file with an empty side: a diff editor, or the binary message. */
async function diffOfWorkingFile(bytes: Buffer): Promise<{ diffed: boolean; message?: string }> {
  const file = path.join(repo, "u.txt");
  fs.writeFileSync(file, bytes);
  const { GitFileContentProvider, executeDiff } = await import("../providers/GitFileContentProvider");
  const vscode = await import("vscode");
  const empty = GitFileContentProvider.createUri("u.txt", "__empty__", repo);
  await executeDiff(empty, vscode.Uri.file(file), "u.txt");
  const diffed = vscodeMock.commands.executeCommand.mock.calls.some((call: unknown[]) => call[0] === "vscode.diff");
  return { diffed, message: state.infos.find((message) => /Files contents are/.test(message)) };
}

describe("D24 #6: UTF-16 text in a diff is text, not binary", () => {
  it("UTF-16 LE with its byte order mark (the working file): a diff, not \"Files contents are different\"", async () => {
    expect(await diffOfWorkingFile(utf16le("héllo\nworld\n"))).toEqual({ diffed: true, message: undefined });
  });

  it("UTF-16 BE with its byte order mark: a diff", async () => {
    expect(await diffOfWorkingFile(utf16be("héllo\n"))).toEqual({ diffed: true, message: undefined });
  });

  it("UTF-16 LE without a mark, files.encoding utf16le: a diff", async () => {
    state.configuredEncoding = "utf16le";
    expect(await diffOfWorkingFile(Buffer.from("héllo\n", "utf16le"))).toEqual({ diffed: true, message: undefined });
  });

  it("binary content (a NUL, no mark, no UTF-16 encoding set): still binary — \"Files contents are different\", no diff", async () => {
    expect(await diffOfWorkingFile(Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x00, 0x01, 0x02]))).toEqual({ diffed: false, message: "u.txt: Files contents are different" });
  });

  it("Git's version of a UTF-16 file (with its mark) is shown as its text", async () => {
    fs.writeFileSync(path.join(repo, "u.txt"), utf16le("héllo\n"));
    git("add", "u.txt");
    git("commit", "-qm", "u");
    const { GitService } = await import("../git/GitService");
    const { GitFileContentProvider } = await import("../providers/GitFileContentProvider");
    const service = new GitService(repo);
    const provider = new GitFileContentProvider({ getGitServiceByRoot: () => service, getGitService: () => service } as any);
    const uri = GitFileContentProvider.createUri("u.txt", "HEAD", repo);
    expect(await provider.provideTextDocumentContent(uri)).toBe("héllo\n");
    expect(GitFileContentProvider.binaryContent.has(uri.toString())).toBe(false);
    // Without workspace.decode (VS Code before 1.100) too.
    state.noEncodingApi = true;
    const index = GitFileContentProvider.createUri("u.txt", "__index__", repo);
    expect(await provider.provideTextDocumentContent(index)).toBe("héllo\n");
    expect(GitFileContentProvider.binaryContent.has(index.toString())).toBe(false);
  });

  it("isBinaryContent: the mark, the encoding set, else a NUL among the first 8000 bytes", async () => {
    const { isBinaryContent } = await import("../providers/fileEncoding");
    expect(isBinaryContent(utf16le("a"), undefined)).toBe(false);
    expect(isBinaryContent(utf16be("a"), "utf8")).toBe(false);
    expect(isBinaryContent(Buffer.from("a", "utf16le"), "utf16le")).toBe(false);
    expect(isBinaryContent(Buffer.from("a", "utf16le"), "utf8")).toBe(true);
    expect(isBinaryContent(Buffer.from("plain\n"), undefined)).toBe(false);
    expect(isBinaryContent(Buffer.concat([Buffer.alloc(8000, 0x61), Buffer.from([0])]), undefined)).toBe(false);
  });
});
