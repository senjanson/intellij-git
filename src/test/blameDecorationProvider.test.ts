import { beforeEach, describe, expect, it, vi } from "vitest";

const mocks = vi.hoisted(() => ({
  /** Created in module order: filler, Revision, Date, Author, Commit number, then Show Diff On Hover types. */
  decorationTypes: [] as Array<{ dispose: () => void; options: any }>,
  hoverProvider: undefined as any,
  executeCommand: vi.fn(),
  showErrorMessage: vi.fn(),
  listeners: {} as Record<string, (value: any) => void>,
  activeEditor: undefined as any,
  visibleEditors: [] as any[],
}));

vi.mock("vscode", () => {
  const event = (name: string) => (handler: (value: any) => void) => {
    mocks.listeners[name] = handler;
    return { dispose() { delete mocks.listeners[name]; } };
  };
  return {
    window: {
      createTextEditorDecorationType: vi.fn((options: any) => {
        const type = { dispose: vi.fn(), options };
        mocks.decorationTypes.push(type);
        return type;
      }),
      get activeTextEditor() {
        return mocks.activeEditor;
      },
      get visibleTextEditors() {
        return mocks.visibleEditors;
      },
      activeColorTheme: { kind: 2 },
      onDidChangeActiveTextEditor: event("activeEditor"),
      onDidChangeVisibleTextEditors: event("visibleEditors"),
      onDidChangeActiveColorTheme: event("theme"),
      onDidChangeTextEditorSelection: event("selection"),
      onDidChangeTextEditorVisibleRanges: event("visibleRanges"),
      showErrorMessage: mocks.showErrorMessage,
    },
    workspace: {
      textDocuments: [],
      onDidChangeTextDocument: event("changeDocument"),
      onDidCloseTextDocument: event("closeDocument"),
    },
    commands: { executeCommand: mocks.executeCommand },
    languages: {
      registerHoverProvider: (_selector: unknown, provider: unknown) => {
        mocks.hoverProvider = provider;
        return { dispose() {} };
      },
    },
    DecorationRangeBehavior: { ClosedOpen: 1 },
    Range: class {
      constructor(readonly startLine: number, readonly startCharacter: number, readonly endLine: number, readonly endCharacter: number) {}
    },
    MarkdownString: class {
      isTrusted: unknown;
      constructor(public value = "") {}
    },
    Uri: { from: (parts: any) => ({ ...parts, toString: () => `${parts.scheme}:${parts.path}?${parts.query}` }) },
  };
});

import { GitService } from "../git/GitService";
import {
  annotationPalette,
  buildAnnotationModel,
  buildTooltipMarkdown,
  computeOrderColors,
  formatPrettyDate,
  generateLinearColorSequence,
  shortenName,
} from "../providers/blamePresentation";
import type { BlameInfo } from "../types";

function blame(overrides: Partial<BlameInfo>): BlameInfo {
  return {
    hash: "a".repeat(40),
    shortHash: "aaaaaaaa",
    authorName: "John Smith",
    authorEmail: "john@example.com",
    authorDate: "",
    authorTimestamp: new Date(2023, 11, 20, 12).getTime() / 1000,
    summary: "subject",
    lineNumber: 1,
    isUncommitted: false,
    ...overrides,
  };
}

/** The decorations last set on `editor` for decoration type `index` (0 filler, 1 Revision, 2 Date, 3 Author, 4 Commit number). */
function decorationsOf(editor: { setDecorations: ReturnType<typeof vi.fn> }, index: number): any[] | undefined {
  return editor.setDecorations.mock.calls.filter(([type]) => type === mocks.decorationTypes[index]).at(-1)?.[1];
}

function deferred<T>() {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>((res) => { resolve = res; });
  return { promise, resolve };
}

function fileEditor(fsPath = "/repo/src/file.ts", lines = 3, version = 1) {
  const uri = { scheme: "file", fsPath, path: fsPath, query: "", toString: () => `file://${fsPath}` };
  return {
    document: { uri, version, lineCount: lines, getText: () => "buffer text", isDirty: true },
    setDecorations: vi.fn(),
    selection: { active: { line: 0 } },
  };
}

const flush = async () => {
  for (let i = 0; i < 5; i++) await Promise.resolve();
};

describe("blamePresentation (IntelliJ annotation gutter)", () => {
  it("builds the 21-color Order palette from the 5 new UI anchors like ColorGenerator", () => {
    const dark = annotationPalette("dark");
    expect(dark).toHaveLength(21);
    expect(dark[0]).toBe("#2f5194");
    expect(dark[5]).toBe("#2d416b");
    expect(dark[20]).toBe("#22252e");
    expect(annotationPalette("light")[0]).toBe("#a1bef7");
    expect(annotationPalette("light")[20]).toBe("#f7f8fa");
    // (int)(val1 + (val2 - val1) * ratio) truncates toward zero.
    expect(generateLinearColorSequence(["#000000", "#0a0a0a"], 1)).toEqual(["#000000", "#050505", "#0a0a0a"]);
  });

  it("colors revisions by their rank in the file history and skips a single revision", () => {
    const palette = annotationPalette("light");
    const colors = computeOrderColors(["new", "mid", "old"], palette)!;
    expect(colors.get("new")).toBe(palette[0]);
    expect(colors.get("mid")).toBe(palette[7]);
    expect(colors.get("old")).toBe(palette[14]);
    expect(computeOrderColors(["only"], palette)).toBeUndefined();
  });

  it("formats dates like formatPrettyDate: Today / Yesterday by calendar day, else the short date", () => {
    const now = new Date(2024, 0, 5, 0, 30);
    expect(formatPrettyDate(new Date(2024, 0, 5, 0, 1).getTime() / 1000, now, "en-US")).toBe("Today");
    // 23:59 the day before is "Yesterday" although less than an hour ago.
    expect(formatPrettyDate(new Date(2024, 0, 4, 23, 59).getTime() / 1000, now, "en-US")).toBe("Yesterday");
    expect(formatPrettyDate(new Date(2023, 11, 31, 10).getTime() / 1000, now, "en-US")).toBe("12/31/23");
  });

  it("shortens author names like ShortNameType (default: last name)", () => {
    expect(shortenName("John Smith <john@example.com>")).toBe("Smith");
    expect(shortenName("John Smith <john@example.com>", "firstname")).toBe("John");
    expect(shortenName("John Smith <john@example.com>", "initials")).toBe("JS");
    expect(shortenName("John Smith <john@example.com>", "email")).toBe("john@example.com");
    expect(shortenName("john.smith@example.com")).toBe("Smith");
    expect(shortenName("asen")).toBe("asen");
  });

  it("pads Date and Author columns to one width, colors the last commit and leaves uncommitted lines blank", () => {
    const newest = "b".repeat(40);
    const model = buildAnnotationModel(
      [
        blame({ hash: newest, lineNumber: 1, authorName: "Al Li", authorTimestamp: new Date(2024, 0, 5, 9).getTime() / 1000 }),
        blame({ lineNumber: 2, authorName: "Johnathan Smithers" }),
        blame({ hash: "0".repeat(40), lineNumber: 3, isUncommitted: true }),
      ],
      {
        lineCount: 4,
        kind: "dark",
        revisions: [newest, "a".repeat(40)],
        now: new Date(2024, 0, 5, 10),
        locale: "en-US",
      },
    );
    const nbsp = " ";
    // "Today" / "12/20/23" → date column 8 wide; "Li" / "Smithers" → 8 wide.
    expect(model.width).toBe(8 + 1 + 8 + 1);
    expect(model.lines).toHaveLength(4);
    expect(model.lines[0].text).toBe(`Today${nbsp.repeat(4)}Li${nbsp.repeat(7)}`);
    // E-17: the new UI paints the last commit in ANNOTATIONS_LAST_COMMIT_COLOR, not bold.
    expect(model.lines[0]).toMatchObject({ line: 0, bold: false, color: "#ced0d6", backgroundColor: "#2f5194" });
    expect(model.columns).toEqual([{ id: "date", width: 8 }, { id: "author", width: 8 }]);
    expect(model.lines[0].cells).toEqual(["Today", "Li"]);
    expect(model.lines[1].text).toBe(`12/20/23${nbsp}Smithers${nbsp}`);
    expect(model.lines[1]).toMatchObject({ bold: false, color: "#8d9199", backgroundColor: annotationPalette("dark")[10] });
    // Not committed yet: same width (code stays aligned), no text, color or blame.
    for (const line of [model.lines[2], model.lines[3]]) {
      expect(line.text).toBe(nbsp.repeat(model.width));
      expect(line.blame).toBeUndefined();
      expect(line.backgroundColor).toBeUndefined();
    }
  });

  it("writes the tooltip like GitFileAnnotation: commit link, Author, Date, Path, full message", () => {
    const markdown = buildTooltipMarkdown(
      blame({ filename: "old/name.ts" }),
      { commitLink: "command:open", annotatedPath: "src/file.ts", message: "Subject\n\nBody *text*", locale: "en-US" },
    );
    const lines = markdown.split("\n");
    expect(lines[0]).toBe(`commit [${"a".repeat(40)}](command:open)  `);
    expect(markdown).toContain("Author: John Smith \\<john@example\\.com\\>");
    expect(markdown).toContain("Date: ");
    expect(markdown).toContain("Path: old/name\\.ts");
    expect(markdown).toContain("Subject  \n  \nBody \\*text\\*");
    expect(buildTooltipMarkdown(blame({}), { commitLink: "x" })).toMatch(/subject {2}\n\\\.\\\.\\\.$/);
  });
});

describe("GitService blame options", () => {
  it("Options ▸ Ignore Whitespaces adds -w (GitAnnotationProvider)", async () => {
    const service = new GitService("/repo");
    const git = vi.fn().mockResolvedValue("");
    (service as any).git = git;
    await service.getBlame("/repo/a.txt", { revision: "abc", ignoreWhitespace: true });
    expect(git).toHaveBeenLastCalledWith(["blame", "--porcelain", "--encoding=UTF-8", "-w", "abc", "--", "a.txt"]);
    await service.getBlame("/repo/a.txt", { revision: "abc", ignoreWhitespace: false });
    expect(git).toHaveBeenLastCalledWith(["blame", "--porcelain", "--encoding=UTF-8", "abc", "--", "a.txt"]);
  });
});

describe("GitService blame porcelain parsing", () => {
  it("keeps orig line, filename and previous revision per line", () => {
    const service = new GitService("/repo");
    const sha = "c".repeat(40);
    const parent = "d".repeat(40);
    const output = [
      `${sha} 7 1 1`,
      "author Jane Roe",
      "author-mail <jane@example.com>",
      "author-time 1700000000",
      "committer-time 1700000100",
      "summary change",
      `previous ${parent} old path.ts`,
      "filename new path.ts",
      "\tline one",
      `${"0".repeat(40)} 2 2 1`,
      "author Not Committed Yet",
      "author-mail <not.committed.yet>",
      "author-time 1700000200",
      "committer-time 1700000200",
      "summary Version of file.ts from file.ts",
      "filename new path.ts",
      "\tline two",
      "",
    ].join("\n");
    const blames = (service as any)._parseBlameOutput(output) as BlameInfo[];
    expect(blames[0]).toMatchObject({
      hash: sha,
      lineNumber: 1,
      originalLineNumber: 7,
      authorEmail: "jane@example.com",
      committerTimestamp: 1700000100,
      previousHash: parent,
      previousFilename: "old path.ts",
      filename: "new path.ts",
      isUncommitted: false,
    });
    // "previous" must not leak from the record before.
    expect(blames[1]).toMatchObject({ lineNumber: 2, isUncommitted: true, previousHash: undefined });
  });
});

describe("BlameDecorationProvider", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    mocks.activeEditor = undefined;
    mocks.visibleEditors = [];
  });

  async function createProvider(service: any) {
    const { BlameDecorationProvider } = await import("../providers/BlameDecorationProvider");
    return new BlameDecorationProvider({
      getGitService: () => service,
      getGitServiceByRoot: () => service,
    } as any);
  }

  it("annotates one editor from its buffer and toggles it off without touching other editors", async () => {
    const editor = fileEditor();
    const other = fileEditor("/repo/other.ts");
    mocks.activeEditor = editor;
    mocks.visibleEditors = [editor, other];
    const service = {
      workspaceRoot: "/repo",
      getBlame: vi.fn().mockResolvedValue([blame({ lineNumber: 1 })]),
      getFileRevisions: vi.fn().mockResolvedValue([{ hash: "a".repeat(40), message: "full message" }]),
    };
    const provider = await createProvider(service);

    await provider.toggle(editor as any);

    expect(service.getBlame).toHaveBeenCalledWith("/repo/src/file.ts", { contents: "buffer text", ignoreWhitespace: true });
    expect(service.getFileRevisions).toHaveBeenCalledWith("src/file.ts", undefined);
    const decorations = decorationsOf(editor, 0)!;
    expect(decorations).toHaveLength(3);
    // FillerColumn, then the Date and Author columns in the UI font.
    expect(decorations[0].renderOptions.before).toMatchObject({ width: "8px" });
    expect(decorationsOf(editor, 2)![0].renderOptions.before).toMatchObject({ fontWeight: "normal", width: expect.stringMatching(/ch$/) });
    expect(mocks.decorationTypes[2].options.before.textDecoration).toMatch(/font-family: var\(--vscode-font-family, -apple-system/);
    expect(decorationsOf(editor, 3)).toHaveLength(3);
    // The last column leaves an unpainted gap before the code.
    expect(decorationsOf(editor, 3)![0].renderOptions.before.margin).toBe("0 1ch 0 0");
    expect(decorationsOf(editor, 2)![0].renderOptions.before.margin).toBeUndefined();
    expect(decorationsOf(editor, 1)).toEqual([]);
    expect(decorations[0].hoverMessage.value).toContain("full message");
    expect(decorations[0].hoverMessage.isTrusted).toEqual({ enabledCommands: ["intellijGit.openCommitInLog"] });
    const args = decorations[0].hoverMessage.value.match(/openCommitInLog\?([^)]*)/)[1];
    expect(JSON.parse(decodeURIComponent(args))).toEqual([{ hash: "a".repeat(40), workspaceRoot: "/repo" }]);
    expect(decorations[1].hoverMessage).toBeUndefined();
    expect(other.setDecorations).not.toHaveBeenCalled();
    expect(mocks.executeCommand).toHaveBeenCalledWith("setContext", "intellijGit.blameActive", true);
    expect(mocks.executeCommand).toHaveBeenCalledWith("setContext", "intellijGit.blameUnannotatedLines", [2, 3]);
    expect(provider.getLineBlame(editor.document.uri as any, 0)?.hash).toBe("a".repeat(40));

    // An edit shifts lines: until the reload maps them again, line actions
    // get no annotation rather than another line's commit.
    vi.useFakeTimers();
    try {
      mocks.listeners.changeDocument({ document: editor.document, contentChanges: [{}] });
      expect(provider.getLineBlame(editor.document.uri as any, 0)).toBeUndefined();
    } finally {
      vi.clearAllTimers();
      vi.useRealTimers();
    }

    await provider.toggle(editor as any);
    for (let index = 0; index < 5; index++) expect(decorationsOf(editor, index)).toEqual([]);
    expect(provider.isAnnotated(editor.document.uri as any)).toBe(false);
    expect(mocks.executeCommand).toHaveBeenLastCalledWith("setContext", "intellijGit.blameUnannotatedLines", []);
  });

  it("drops a slow annotation when the editor's annotations are closed meanwhile", async () => {
    const editor = fileEditor();
    mocks.activeEditor = editor;
    mocks.visibleEditors = [editor];
    const pending = deferred<BlameInfo[]>();
    const service = {
      workspaceRoot: "/repo",
      getBlame: vi.fn().mockReturnValue(pending.promise),
      getFileRevisions: vi.fn().mockResolvedValue([]),
    };
    const provider = await createProvider(service);
    const annotating = provider.annotate(editor as any);
    provider.close(editor.document.uri as any);
    pending.resolve([blame({})]);
    await annotating;
    for (const [, decorations] of editor.setDecorations.mock.calls) expect(decorations).toEqual([]);
  });

  it("does nothing for an unversioned, added or ignored file (AnnotateLocalFileAction.isEnabled)", async () => {
    const editor = fileEditor();
    mocks.activeEditor = editor;
    mocks.visibleEditors = [editor];
    for (const status of ["? src/file.ts\0", "! src/file.ts\0", "1 A. N... 000000 100644 100644 0 1 src/file.ts\0", "1 .A N... 000000 000000 100644 0 0 src/file.ts\0"]) {
      const service = {
        workspaceRoot: "/repo",
        git: vi.fn().mockResolvedValue(status),
        getBlame: vi.fn().mockResolvedValue([blame({})]),
        getFileRevisions: vi.fn().mockResolvedValue([]),
      };
      const provider = await createProvider(service);
      mocks.showErrorMessage.mockClear();
      await provider.toggle(editor as any);
      expect(service.git).toHaveBeenCalledWith(expect.arrayContaining(["status", "--ignored=matching", "--", ":(literal)src/file.ts"]));
      expect(service.getBlame).not.toHaveBeenCalled();
      expect(provider.isAnnotated(editor.document.uri as any)).toBe(false);
      expect(mocks.showErrorMessage).not.toHaveBeenCalled();
    }
    const tracked = {
      workspaceRoot: "/repo",
      git: vi.fn().mockResolvedValue("1 .M N... 100644 100644 100644 0 0 src/file.ts\0"),
      getBlame: vi.fn().mockResolvedValue([blame({})]),
      getFileRevisions: vi.fn().mockResolvedValue([]),
    };
    await (await createProvider(tracked)).toggle(editor as any);
    expect(tracked.getBlame).toHaveBeenCalled();
  });

  it("re-annotates the edited buffer after typing pauses and closes with the document", async () => {
    vi.useFakeTimers();
    try {
      const editor = fileEditor();
      mocks.activeEditor = editor;
      mocks.visibleEditors = [editor];
      const service = {
        workspaceRoot: "/repo",
        getBlame: vi.fn().mockResolvedValue([blame({})]),
        getFileRevisions: vi.fn().mockResolvedValue([]),
      };
      const provider = await createProvider(service);
      await provider.annotate(editor as any);
      expect(service.getBlame).toHaveBeenCalledTimes(1);

      mocks.listeners.changeDocument({ document: editor.document, contentChanges: [{}] });
      mocks.listeners.changeDocument({ document: editor.document, contentChanges: [{}] });
      await vi.advanceTimersByTimeAsync(400);
      expect(service.getBlame).toHaveBeenCalledTimes(2);

      mocks.listeners.closeDocument(editor.document);
      expect(provider.isAnnotated(editor.document.uri as any)).toBe(false);
    } finally {
      vi.useRealTimers();
    }
  });

  it("annotates a past revision document with git blame <revision>", async () => {
    const uri = {
      scheme: "intellij-git",
      path: "/src/file.ts",
      query: "ref=abc1234&root=%2Frepo",
      toString: () => "intellij-git:/src/file.ts?ref=abc1234",
    };
    const editor = { document: { uri, version: 1, lineCount: 1, getText: () => "" }, setDecorations: vi.fn() };
    mocks.activeEditor = editor;
    mocks.visibleEditors = [editor];
    const service = {
      workspaceRoot: "/repo",
      getBlame: vi.fn().mockResolvedValue([blame({})]),
      getFileRevisions: vi.fn().mockResolvedValue([]),
    };
    const provider = await createProvider(service);
    await provider.annotate(editor as any);
    expect(service.getBlame).toHaveBeenCalledWith("/repo/src/file.ts", { revision: "abc1234", ignoreWhitespace: true });
    expect(service.getFileRevisions).toHaveBeenCalledWith("src/file.ts", "abc1234");
  });

  it("Show Diff On Hover highlights what the line's commit changed while its annotation is hovered (E-05)", async () => {
    const editor: any = fileEditor("/repo/src/file.ts", 2);
    editor.document.lineAt = () => ({ text: "added" });
    mocks.activeEditor = editor;
    mocks.visibleEditors = [editor];
    const service = {
      workspaceRoot: "/repo",
      getBlame: vi.fn().mockResolvedValue([
        blame({ lineNumber: 1, originalLineNumber: 2, filename: "src/file.ts", previousHash: "p".repeat(40), previousFilename: "src/file.ts" }),
      ]),
      getFileRevisions: vi.fn().mockResolvedValue([]),
      getFileAtRevision: vi.fn(async (ref: string) => (ref.startsWith("p") ? "keep\n" : "keep\nadded\n")),
    };
    const provider = await createProvider(service);
    await provider.annotate(editor);
    const inserted = mocks.decorationTypes[5];
    expect(inserted.options).toMatchObject({ isWholeLine: true, light: { backgroundColor: "#bee6be" } });

    mocks.hoverProvider.provideHover(editor.document, { line: 0, character: 0 });
    await flush();
    await flush();
    expect(service.getFileAtRevision).toHaveBeenCalledWith("a".repeat(40), "src/file.ts");
    expect(decorationsOf(editor, 5)).toEqual([expect.objectContaining({ startLine: 0 })]);

    // Hovering the code (not the annotation) removes the highlight.
    mocks.hoverProvider.provideHover(editor.document, { line: 0, character: 3 });
    expect(decorationsOf(editor, 5)).toEqual([]);
    // A line not committed yet has nothing to show.
    mocks.hoverProvider.provideHover(editor.document, { line: 1, character: 0 });
    await flush();
    expect(decorationsOf(editor, 5)).toEqual([]);
  });

  it("reports a failed first annotation and does not stay annotated", async () => {
    const editor = fileEditor();
    mocks.activeEditor = editor;
    mocks.visibleEditors = [editor];
    const service = {
      workspaceRoot: "/repo",
      getBlame: vi.fn().mockRejectedValue(new Error("fatal: no such path 'src/file.ts' in HEAD")),
      getFileRevisions: vi.fn().mockResolvedValue([]),
    };
    const warn = vi.spyOn(console, "warn").mockImplementation(() => undefined);
    try {
      const provider = await createProvider(service);
      await provider.annotate(editor as any);
      expect(provider.isAnnotated(editor.document.uri as any)).toBe(false);
      expect(mocks.showErrorMessage).toHaveBeenCalledWith("Annotate: fatal: no such path 'src/file.ts' in HEAD");
    } finally {
      warn.mockRestore();
    }
  });
});

describe("View ▸ Colors: Author mode", () => {
  it("shuffles the palette like getAuthorsColors and colors revisions by their sorted author", async () => {
    const { authorPalette, computeAuthorColors } = await import("../providers/blamePresentation");
    const palette = annotationPalette("light");
    const shuffled = authorPalette(palette);
    expect(shuffled).toHaveLength(21);
    expect(shuffled.slice(0, 3)).toEqual([palette[0], palette[4], palette[8]]);
    const colors = computeAuthorColors(new Map([["h1", "Zed"], ["h2", "Amy"], ["h3", "Zed"]]), palette)!;
    expect(colors.get("h2")).toBe(shuffled[0]);
    expect(colors.get("h1")).toBe(shuffled[1]);
    expect(colors.get("h3")).toBe(shuffled[1]);
    const hidden = buildAnnotationModel([blame({})], { lineCount: 1, kind: "light", revisions: ["a".repeat(40), "x"], colorMode: "none" });
    expect(hidden.lines[0].backgroundColor).toBeUndefined();
    const names = buildAnnotationModel([blame({})], { lineCount: 1, kind: "light", nameType: "initials", now: new Date(2024, 0, 1), locale: "en-US" });
    expect(names.lines[0].text).toContain("JS");
  });
});
