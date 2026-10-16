import { describe, expect, it, vi } from "vitest";
import { BASE, LEFT, MergeConflictModel, RIGHT, SIDE_LEFT, SIDE_RIGHT } from "@/merge/MergeModel";
import { MergeDocument, applyModification } from "@/merge/MergeDocument";
import { IterativeMergeSession, decodeMergeContents, encodeMergeResult, type MergeSessionBackend } from "@/merge/IterativeMergeSession";

const lines = (...values: string[]) => values.join("\n");

function model(left: string, base: string, right: string) {
  const result = new MergeConflictModel([left, base, right]);
  result.rediff();
  return result;
}

describe("MergeDocument (IntelliJ Document / DiffUtil line semantics)", () => {
  it("replaceString keeps the common prefix and suffix untouched", () => {
    const document = new MergeDocument("abcdef");
    const events: Array<{ offset: number; oldFragment: string; newFragment: string }> = [];
    document.addListener({ beforeDocumentChange: (event) => events.push(event), documentChanged: () => undefined });
    document.replaceString(0, 6, "abXYef");
    expect(document.text).toBe("abXYef");
    expect(events).toEqual([{ offset: 2, oldFragment: "cd", newFragment: "XY" }]);
    document.setText("abXYef");
    expect(events).toHaveLength(1);
  });

  it("applyModification inserts, deletes and replaces whole lines", () => {
    const document = new MergeDocument(lines("a", "b", "c"));
    applyModification(document, 1, 1, ["x"]);
    expect(document.text).toBe(lines("a", "x", "b", "c"));
    applyModification(document, 4, 4, ["end"]);
    expect(document.text).toBe(lines("a", "x", "b", "c", "end"));
    applyModification(document, 0, 2, []);
    expect(document.text).toBe(lines("b", "c", "end"));
    applyModification(document, 1, 3, ["y", "z"]);
    expect(document.text).toBe(lines("b", "y", "z"));
  });
});

describe("MergeConflictModel", () => {
  const base = lines("one", "two", "three", "four", "five");

  it("finds non-conflicting changes and applies them all", () => {
    const m = model(lines("ONE", "two", "three", "four", "five"), base, lines("one", "two", "three", "four", "FIVE"));
    expect(m.getAllChanges().map((change) => [change.diffType, change.isConflict])).toEqual([["MODIFIED", false], ["MODIFIED", false]]);
    expect(m.output.text).toBe(base);
    expect(m.getChangesCount()).toBe(2);
    expect(m.hasNonConflictedChanges(BASE)).toBe(true);
    expect(m.resolveAllChangesAutomatically()).toBe(true);
    expect(m.output.text).toBe(lines("ONE", "two", "three", "four", "FIVE"));
    expect(m.getUnresolvedChanges()).toHaveLength(0);
    expect(m.contentModified).toBe(true);
  });

  it("applies non-conflicting changes of one side only", () => {
    const m = model(lines("ONE", "two", "three", "four", "five"), base, lines("one", "two", "three", "four", "FIVE"));
    m.executeMergeCommand(() => {
      for (const change of m.getAllChanges()) if (!change.isConflict) m.resolveChangeAutomatically(change.index, LEFT);
    });
    expect(m.output.text).toBe(lines("ONE", "two", "three", "four", "five"));
    expect(m.getUnresolvedChanges()).toHaveLength(1);
    expect(m.hasNonConflictedChanges(LEFT)).toBe(false);
    expect(m.hasNonConflictedChanges(RIGHT)).toBe(true);
  });

  it("resolves a simple conflict with the magic wand (ComparisonMergeUtil.tryResolveConflict)", () => {
    const m = model("let a = 1, b = 0;", "let a = 0, b = 0;", "let a = 0, b = 3;");
    const [change] = m.getAllChanges();
    // Both sides changed the line, but different words: a TEXT-resolvable conflict.
    expect(change.isConflict).toBe(true);
    expect(m.canResolveChangeAutomatically(change.index, BASE)).toBe(true);
    m.executeMergeCommand(() => m.resolveChangeAutomatically(change.index, BASE));
    expect(m.output.text).toBe("let a = 1, b = 3;");
    expect(change.isResolved).toBe(true);
  });

  it("applying both sides of a real conflict appends the second one", () => {
    const m = model(lines("a", "left", "c"), lines("a", "b", "c"), lines("a", "right", "c"));
    const [change] = m.getAllChanges();
    expect(change.isConflict).toBe(true);
    expect(m.canResolveChangeAutomatically(change.index, BASE)).toBe(false);
    m.executeMergeCommand(() => m.replaceChange(change.index, SIDE_LEFT, false));
    expect(m.output.text).toBe(lines("a", "left", "c"));
    expect(change.isOnesideAppliedConflict).toBe(true);
    expect(change.isSideResolved(SIDE_LEFT)).toBe(true);
    expect(change.isResolved).toBe(false);
    m.executeMergeCommand(() => m.replaceChange(change.index, SIDE_RIGHT, false));
    expect(m.output.text).toBe(lines("a", "left", "right", "c"));
    expect(change.isResolved).toBe(true);
    expect([change.resultStartLine, change.resultEndLine]).toEqual([1, 3]);
  });

  it("Ctrl+click applies a side and resolves the conflict at once", () => {
    const m = model(lines("a", "left", "c"), lines("a", "b", "c"), lines("a", "right", "c"));
    const [change] = m.getAllChanges();
    m.executeMergeCommand(() => m.replaceChange(change.index, SIDE_RIGHT, true));
    expect(m.output.text).toBe(lines("a", "right", "c"));
    expect(change.isResolved).toBe(true);
  });

  it("ignoring one side of a conflict keeps the other side's operations", () => {
    const m = model(lines("a", "left", "c"), lines("a", "b", "c"), lines("a", "right", "c"));
    const [change] = m.getAllChanges();
    m.executeMergeCommand(() => m.ignoreChange(change.index, SIDE_LEFT, false));
    expect(change.isSideResolved(SIDE_LEFT)).toBe(true);
    expect(change.isResolved).toBe(false);
    expect(m.output.text).toBe(lines("a", "b", "c"));
  });

  it("accepting a side replaces the whole result and marks it reviewed", () => {
    const left = lines("ONE", "two", "x", "four", "five");
    const right = lines("one", "two", "y", "four", "FIVE");
    const m = model(left, base, right);
    m.acceptRevisionForSide(SIDE_RIGHT);
    expect(m.output.text).toBe(right);
    expect(m.chosenSide).toBe(SIDE_RIGHT);
    expect(m.wasReviewed).toBe(true);
    expect(m.getUnresolvedChanges()).toHaveLength(0);
    m.acceptRevisionForSide(SIDE_LEFT);
    expect(m.output.text).toBe(left);
  });

  it("tracks manual edits of the result and resets a resolved change to the base", () => {
    const m = model(lines("ONE", "two", "three", "four", "five"), base, lines("one", "two", "three", "four", "FIVE"));
    const [first, second] = m.getAllChanges();
    m.executeMergeCommand(() => m.replaceChange(first.index, SIDE_LEFT, false));
    // Typing two new lines before the second change moves it down.
    const offset = m.output.text.indexOf("four");
    m.output.insertString(offset, "new 1\nnew 2\n");
    expect([second.resultStartLine, second.resultEndLine]).toEqual([6, 7]);
    m.executeMergeCommand(() => m.resetResolvedChange(first.index));
    expect(first.isResolved).toBe(false);
    expect(m.output.text.split("\n")[0]).toBe("one");
  });

  it("snapshots restore the result and the change states", () => {
    const m = model(lines("a", "left", "c"), lines("a", "b", "c"), lines("a", "right", "c"));
    m.executeMergeCommand(() => m.replaceChange(0, SIDE_LEFT, false));
    const snapshot = m.snapshot();
    const other = model(lines("a", "left", "c"), lines("a", "b", "c"), lines("a", "right", "c"));
    other.restoreSnapshot(snapshot);
    expect(other.output.text).toBe(m.output.text);
    expect(other.getAllChanges()[0].isOnesideAppliedConflict).toBe(true);
    expect(other.storeStates()).toEqual(m.storeStates());
  });

  it("a deleted change resolves itself when its result range becomes empty", () => {
    const m = model(lines("a", "c"), lines("a", "b", "c"), lines("a", "b", "c"));
    const [change] = m.getAllChanges();
    expect(change.diffType).toBe("DELETED");
    const start = m.output.text.indexOf("b");
    m.output.deleteString(start, start + 2);
    expect(change.isResolved).toBe(true);
  });

  it("modify/delete file conflicts never resolve automatically", () => {
    const m = new MergeConflictModel([lines("a", "B"), lines("a", "b"), ""], "MODIFIED_DELETED");
    m.rediff();
    expect(m.getAutoResolvableChanges()).toHaveLength(0);
  });
});

describe("IterativeMergeSession", () => {
  function backend(files: Record<string, { base: string | null; yours: string | null; theirs: string | null; binary?: boolean }>) {
    const written = new Map<string, string | null>();
    const accepted: Array<[string[], number]> = [];
    const api: MergeSessionBackend = {
      loadContents: async (path) => {
        const file = files[path];
        const buffer = (text: string | null) => (text === null ? null : file.binary ? Buffer.from([0, 1, 2]) : Buffer.from(text));
        const conflictType = file.yours === null ? "DELETED_MODIFIED" : file.theirs === null ? "MODIFIED_DELETED" : "DEFAULT";
        return decodeMergeContents(path, { base: buffer(file.base), yours: buffer(file.yours), theirs: buffer(file.theirs) }, conflictType);
      },
      acceptSide: vi.fn(async (paths, side) => {
        accepted.push([paths, side]);
      }),
      writeResolved: vi.fn(async (path, content) => {
        written.set(path, content === null ? null : content.toString("utf8"));
      }),
    };
    return { api, written, accepted };
  }

  const files = {
    "a.txt": { base: lines("1", "2", "3"), yours: lines("1", "Y", "3"), theirs: lines("1", "T", "3") },
    "b.txt": { base: lines("x", "y"), yours: lines("X", "y"), theirs: lines("x", "Y") },
    "img.png": { base: "", yours: "", theirs: "", binary: true },
  };

  it("accepts text files only in their model and binary files in Git right away", async () => {
    const { api, written, accepted } = backend(files);
    const session = new IterativeMergeSession(Object.keys(files), api);
    await session.acceptForResolution(["a.txt", "img.png"], SIDE_LEFT);
    expect(accepted).toEqual([[["img.png"], SIDE_LEFT]]);
    expect(session.unresolvedFiles).toEqual(["a.txt", "b.txt"]);
    expect(session.isFileResolved("a.txt")).toBe(true);
    expect(written.size).toBe(0);
    expect(session.canAcceptAndFinish).toBe(false);
  });

  it("resolves simple conflicts across files and reports the counts", async () => {
    const { api } = backend(files);
    const session = new IterativeMergeSession(["a.txt", "b.txt"], api);
    const status = await session.resolveAutomatically(["a.txt", "b.txt"]);
    // Adjacent changes of both sides form one conflict (FairMergeBuilder), resolved by the magic wand.
    expect(status).toEqual({ resolvedByAutoResolve: 1, totalUnresolved: 1, filesWithUnresolved: 1 });
    expect(session.getResolvedFiles()).toEqual(["b.txt"]);
    expect(session.fileState("b.txt")).toMatchObject({ resolved: true, resolvedChanges: 1, totalChanges: 1 });
    expect(session.fileState("a.txt")).toMatchObject({ resolved: false, resolvedChanges: 0, totalChanges: 1 });
  });

  it("opens the selection first, then unresolved and resolved but unreviewed files", async () => {
    const { api } = backend(files);
    const session = new IterativeMergeSession(["a.txt", "b.txt"], api);
    await session.resolveAutomatically(["a.txt", "b.txt"]);
    expect(session.getFilesToOpen(["b.txt"], ["a.txt", "b.txt"])).toEqual(["b.txt", "a.txt"]);
    expect(session.getFilesToOpen([], ["a.txt", "b.txt"])).toEqual(["a.txt", "b.txt"]);
  });

  it("finishes resolved files and keeps partially resolved ones out of Git", async () => {
    const { api, written } = backend(files);
    const session = new IterativeMergeSession(["a.txt", "b.txt"], api);
    await session.resolveAutomatically(["a.txt", "b.txt"]);
    await session.finishResolution();
    expect([...written.entries()]).toEqual([["b.txt", lines("X", "Y")]]);
    expect(session.unresolvedFiles).toEqual(["a.txt"]);
  });

  it("revert drops a model and the file returns to its conflicted state", async () => {
    const { api } = backend(files);
    const session = new IterativeMergeSession(["b.txt"], api);
    await session.resolveAutomatically(["b.txt"]);
    session.revert(["b.txt"]);
    expect(session.isFileResolved("b.txt")).toBe(false);
    expect(session.fileState("b.txt").totalChanges).toBeUndefined();
  });

  it("a merge window applied with unresolved changes resolves the file immediately", async () => {
    const { api, written } = backend(files);
    const session = new IterativeMergeSession(["a.txt", "b.txt"], api);
    const model = (await session.prepareModel("a.txt"))!;
    await session.onMergeWindowFinished("a.txt", "RESOLVED", model.snapshot());
    expect(written.get("a.txt")).toBe(lines("1", "2", "3"));
    expect(session.unresolvedFiles).toEqual(["b.txt"]);
  });

  it("Save and Close keeps the window's result without touching Git", async () => {
    const { api, written } = backend(files);
    const session = new IterativeMergeSession(["a.txt"], api);
    const model = (await session.prepareModel("a.txt"))!;
    model.executeMergeCommand(() => model.replaceChange(0, SIDE_RIGHT, true));
    await session.onMergeWindowFinished("a.txt", "CANCEL", model.snapshot());
    expect(written.size).toBe(0);
    expect(session.isFileResolved("a.txt")).toBe(true);
    expect(session.isFileReviewed("a.txt")).toBe(true);
    expect(session.canAcceptAndFinish).toBe(true);
  });

  it("accepting the side that deleted the file removes it", async () => {
    const { api, written } = backend({ "gone.txt": { base: lines("a"), yours: lines("a", "b"), theirs: null } });
    const session = new IterativeMergeSession(["gone.txt"], api);
    await session.acceptForResolution(["gone.txt"], SIDE_RIGHT);
    await session.finishResolution();
    expect(written.get("gone.txt")).toBeNull();
  });

  it("keeps CRLF line separators and the BOM when writing the result", () => {
    const contents = decodeMergeContents("w.txt", { base: Buffer.from("﻿a\r\nb\r\n"), yours: Buffer.from("﻿a\r\nB\r\n"), theirs: Buffer.from("﻿a\r\nb\r\n") }, "DEFAULT");
    expect(contents.texts).toEqual(["a\nB\n", "a\nb\n", "a\nb\n"]);
    expect(encodeMergeResult("a\nB\n", contents).toString("utf8")).toBe("﻿a\r\nB\r\n");
  });
});

describe("Merge results after review fixes", () => {
  function rawBackend(files: Record<string, { base: Buffer | null; yours: Buffer | null; theirs: Buffer | null }>, policy?: () => "DEFAULT" | "IGNORE_WHITESPACES") {
    const written = new Map<string, Buffer | null>();
    const api: MergeSessionBackend = {
      loadContents: async (path) => {
        const file = files[path];
        const conflictType = file.yours === null ? "DELETED_MODIFIED" : file.theirs === null ? "MODIFIED_DELETED" : "DEFAULT";
        return decodeMergeContents(path, file, conflictType);
      },
      acceptSide: async () => undefined,
      writeResolved: async (path, content) => {
        written.set(path, content);
      },
    };
    return { api, written, policy };
  }

  it("deleting the first line keeps the change range on the deleted line", () => {
    const m = model(lines("x", ""), lines("remove", "x", ""), lines("remove", "x", "y", ""));
    m.executeMergeCommand(() => m.replaceChange(0, SIDE_LEFT, false));
    expect(m.output.text).toBe(lines("x", ""));
    expect([m.getLineStart(0), m.getLineEnd(0)]).toEqual([0, 0]);
  });

  it("undoing an accepted deletion puts the line back in place", () => {
    const m = model(lines("x", ""), lines("remove", "x", ""), lines("remove", "x", "y", ""));
    const before = m.storeStates();
    m.executeMergeCommand(() => m.replaceChange(0, SIDE_LEFT, false));
    // The host's undo: the document first, then the change states.
    m.undoOrRedoInProgress = true;
    m.output.insertString(0, "remove\n");
    m.restoreStates(before);
    m.undoOrRedoInProgress = false;
    expect(m.output.text).toBe(lines("remove", "x", ""));
    expect(m.storeStates()).toEqual(before);
  });

  it.each([
    ["first line", lines("remove", "x", "y", ""), lines("remove", "x", ""), lines("x", "")],
    ["middle line", lines("a", "x", "y", ""), lines("a", "remove", "x", ""), lines("a", "x", "")],
    ["last line", lines("a", "x", "y", "remove"), lines("a", "x", "remove"), lines("a", "x")],
  ])("accepting left, right and left again gives each side exactly (%s deleted)", (_name, left, base, right) => {
    const m = model(left, base, right);
    m.acceptRevisionForSide(SIDE_LEFT);
    expect(m.output.text).toBe(left);
    m.acceptRevisionForSide(SIDE_RIGHT);
    expect(m.output.text).toBe(right);
    m.acceptRevisionForSide(SIDE_LEFT);
    expect(m.output.text).toBe(left);
  });

  it("editing after accepting the deleting side keeps the file", async () => {
    const { api, written } = rawBackend({ "gone.txt": { base: Buffer.from("a\n"), yours: Buffer.from("a\nb\n"), theirs: null } });
    const session = new IterativeMergeSession(["gone.txt"], api);
    await session.acceptForResolution(["gone.txt"], SIDE_RIGHT);
    // The merge window continues from the session's model and the user types into the result.
    const sessionModel = session.getModel("gone.txt")!;
    const viewer = new MergeConflictModel(sessionModel.contents, sessionModel.fileConflictType);
    viewer.rediff();
    viewer.restoreSnapshot(sessionModel.snapshot());
    expect(viewer.resolvedSide).toBe(SIDE_RIGHT);
    viewer.output.insertString(0, "keep\n");
    expect(viewer.resolvedSide).toBeNull();
    await session.onMergeWindowFinished("gone.txt", "CANCEL", viewer.snapshot());
    await session.finishResolution();
    expect(written.get("gone.txt")?.toString()).toBe("keep\n");
  });

  it("accepting a side writes its exact bytes, whatever the ignore policy", async () => {
    const right = Buffer.from(" d\nd");
    const { api, written } = rawBackend({ "w.txt": { base: Buffer.from("d\n d"), yours: Buffer.from(""), theirs: right } });
    const session = new IterativeMergeSession(["w.txt"], api, () => "IGNORE_WHITESPACES");
    await session.acceptForResolution(["w.txt"], SIDE_RIGHT);
    await session.finishResolution();
    expect(written.get("w.txt")).toEqual(right);
  });

  it("keeps the bytes of content that is not UTF-8", async () => {
    const latin1 = (text: string) => Buffer.from(text, "latin1");
    const files = {
      "l.txt": { base: latin1("café\n1\n2\n3\n"), yours: latin1("café\nY\n2\n3\n"), theirs: latin1("café\n1\n2\nété\n") },
    };
    const { api, written } = rawBackend(files);
    const session = new IterativeMergeSession(["l.txt"], api);
    const m = (await session.prepareModel("l.txt"))!;
    m.resolveAllChangesAutomatically();
    await session.finishResolution();
    expect(written.get("l.txt")).toEqual(latin1("café\nY\n2\nété\n"));
    expect(session.getContents("l.txt")).toBeUndefined();

    const accept = rawBackend(files);
    const acceptSession = new IterativeMergeSession(["l.txt"], accept.api);
    await acceptSession.acceptForResolution(["l.txt"], SIDE_LEFT);
    await acceptSession.finishResolution();
    expect(accept.written.get("l.txt")).toEqual(files["l.txt"].yours);
  });

  it("models use the merge window's ignore policy, and a snapshot of another policy rediffs", async () => {
    const texts: [string, string, string] = [lines("a ", "b", "X", ""), lines("a", "b", "c", ""), lines("a", "b ", "c", "")];
    const ignoring = new MergeConflictModel(texts);
    ignoring.rediff("IGNORE_WHITESPACES");
    const strict = new MergeConflictModel(texts);
    strict.rediff();
    expect(ignoring.getAllChanges().length).not.toBe(strict.getAllChanges().length);
    strict.restoreSnapshot(ignoring.snapshot());
    expect(strict.policy).toBe("IGNORE_WHITESPACES");
    expect(strict.getAllChanges()).toHaveLength(ignoring.getAllChanges().length);

    const broken = { ...ignoring.snapshot(), states: [] };
    expect(() => strict.restoreSnapshot(broken)).toThrow();
    expect(strict.output.text).toBe(texts[1]);

    const { api } = rawBackend({ "p.txt": { base: Buffer.from(texts[1]), yours: Buffer.from(texts[0]), theirs: Buffer.from(texts[2]) } });
    const session = new IterativeMergeSession(["p.txt"], api, () => "IGNORE_WHITESPACES");
    expect((await session.prepareModel("p.txt"))!.policy).toBe("IGNORE_WHITESPACES");
  });
});

describe("Merge results after the second review", () => {
  function rawBackend(files: Record<string, { base: Buffer | null; yours: Buffer | null; theirs: Buffer | null; binary?: boolean }>, failing = new Set<string>()) {
    const written = new Map<string, Buffer | null>();
    const accepted: string[] = [];
    const api: MergeSessionBackend = {
      loadContents: async (path) => {
        const file = files[path];
        const conflictType = file.yours === null ? "DELETED_MODIFIED" : file.theirs === null ? "MODIFIED_DELETED" : "DEFAULT";
        return decodeMergeContents(path, { ...file, special: file.binary }, conflictType);
      },
      acceptSide: async (paths) => {
        for (const path of paths) {
          if (failing.has(path)) throw new Error(`cannot accept ${path}`);
          accepted.push(path);
        }
      },
      writeResolved: async (path, content) => {
        written.set(path, content);
      },
    };
    return { api, written, accepted };
  }

  it("accepting a side under an ignore policy shows and keeps exactly that side", async () => {
    const right = " d\nd";
    const { api, written } = rawBackend({ "w.txt": { base: Buffer.from("d\n d"), yours: Buffer.from(""), theirs: Buffer.from(right) } });
    const session = new IterativeMergeSession(["w.txt"], api, () => "IGNORE_WHITESPACES");
    await session.acceptForResolution(["w.txt"], SIDE_RIGHT);
    const sessionModel = session.getModel("w.txt")!;
    expect(sessionModel.output.text).toBe(right);
    // Review, then Apply.
    await session.onMergeWindowFinished("w.txt", "RESOLVED", sessionModel.snapshot());
    await session.finishResolution();
    expect(written.get("w.txt")?.toString()).toBe(right);
  });

  it("undoing an edit after accepting the deleting side deletes the file again", async () => {
    const { api, written } = rawBackend({ "gone.txt": { base: Buffer.from("a\n"), yours: Buffer.from("a\nb\n"), theirs: null } });
    const session = new IterativeMergeSession(["gone.txt"], api);
    await session.acceptForResolution(["gone.txt"], SIDE_RIGHT);
    const sessionModel = session.getModel("gone.txt")!;
    const viewer = new MergeConflictModel(sessionModel.contents, sessionModel.fileConflictType);
    viewer.rediff();
    viewer.restoreSnapshot(sessionModel.snapshot());
    viewer.output.insertString(0, "typed\n");
    expect(viewer.resolvedSide).toBeNull();
    viewer.undoOrRedoInProgress = true;
    viewer.output.deleteString(0, "typed\n".length);
    viewer.undoOrRedoInProgress = false;
    expect(viewer.resolvedSide).toBe(SIDE_RIGHT);
    await session.onMergeWindowFinished("gone.txt", "CANCEL", viewer.snapshot());
    await session.finishResolution();
    expect(written.get("gone.txt")).toBeNull();
  });

  it("applying and reverting a change between blank lines restores them", () => {
    const base = "\n\nx\n";
    const m = model("\nx", base, "b\n \na\n");
    for (const change of m.getAllChanges()) {
      const before = m.output.text;
      m.executeMergeCommand(() => m.replaceChange(change.index, SIDE_RIGHT, true));
      m.executeMergeCommand(() => m.resetResolvedChange(change.index));
      expect(m.output.text).toBe(before);
    }
    expect(m.output.text).toBe(base);
  });

  it("a character the original encoding cannot hold fails the save instead of being cut", async () => {
    const latin1 = Buffer.from("café\n1\n", "latin1");
    const { api, written } = rawBackend({ "l.txt": { base: latin1, yours: Buffer.from("café\nY\n", "latin1"), theirs: latin1 } });
    const session = new IterativeMergeSession(["l.txt"], api);
    const m = (await session.prepareModel("l.txt"))!;
    m.executeMergeCommand(() => m.replaceChange(0, SIDE_LEFT, true));
    m.output.insertString(0, "中\n");
    await expect(session.finishResolution()).rejects.toThrow(/original encoding/);
    expect(written.size).toBe(0);
    expect(session.getModel("l.txt")?.output.text).toBe("中\ncafé\nY\n");
  });

  it("accepting several binary files keeps those that succeeded when one fails", async () => {
    const bin = { base: Buffer.from([0, 1]), yours: Buffer.from([0, 2]), theirs: Buffer.from([0, 3]), binary: true };
    const { api, accepted } = rawBackend({ "a.bin": bin, "b.bin": bin }, new Set(["b.bin"]));
    const session = new IterativeMergeSession(["a.bin", "b.bin"], api);
    await expect(session.acceptForResolution(["a.bin", "b.bin"], SIDE_LEFT)).rejects.toThrow(/b\.bin/);
    expect(accepted).toEqual(["a.bin"]);
    expect(session.unresolvedFiles).toEqual(["b.bin"]);
  });
});

describe("Merge results after the third review", () => {
  it("edits typed into a result with unresolved changes count as work Close would discard", async () => {
    const api: MergeSessionBackend = {
      loadContents: async (path) => decodeMergeContents(path, { base: Buffer.from("1\n2\n3\n"), yours: Buffer.from("1\nY\n3\n"), theirs: Buffer.from("1\nT\n3\n") }, "DEFAULT"),
      acceptSide: async () => undefined,
      writeResolved: async () => undefined,
    };
    const session = new IterativeMergeSession(["a.txt"], api);
    const m = (await session.prepareModel("a.txt"))!;
    expect(session.hasPartiallyResolvedFiles).toBe(false);
    m.output.insertString(0, "typed\n");
    expect(m.getResolvedChanges()).toHaveLength(0);
    expect(session.hasPartiallyResolvedFiles).toBe(true);
  });
});
