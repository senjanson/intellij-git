import { describe, expect, it } from "vitest";
import { Compartment, EditorState } from "@codemirror/state";
import { AsyncInputGate, savingLock } from "../webview/merge/resultGuard";

describe("The merge result while it is being saved", () => {
  const saving = new Compartment();
  const editor = (doc: string) => EditorState.create({ doc, extensions: [saving.of([])] });
  const lock = (state: EditorState, on: boolean) => state.update({ effects: saving.reconfigure(savingLock(on)) }).state;

  it("takes no change from any source, including a programmatic one such as a late paste", () => {
    const locked = lock(editor("base"), true);
    const paste = locked.update(locked.replaceSelection("LATE PASTE"), { userEvent: "input.paste" });
    expect(paste.docChanged).toBe(false);
    expect(paste.state.doc.toString()).toBe("base");
    const typed = locked.update({ changes: { from: 4, insert: "!" }, userEvent: "input.type" });
    expect(typed.state.doc.toString()).toBe("base");
    expect(locked.readOnly).toBe(true);
  });

  it("takes changes again once the save failed and the window continues", () => {
    const unlocked = lock(lock(editor("base"), true), false);
    expect(unlocked.update(unlocked.replaceSelection("pasted ")).state.doc.toString()).toBe("pasted base");
    expect(unlocked.readOnly).toBe(false);
  });
});

describe("Input that answers later", () => {
  it("applies while the result takes input", () => {
    const gate = new AsyncInputGate();
    const stillTakesInput = gate.begin();
    expect(stillTakesInput()).toBe(true);
  });

  it("is dropped once the result was sent to be saved, or the editor went away, and later input applies again", () => {
    const gate = new AsyncInputGate();
    const before = gate.begin();
    gate.cancelPending();
    expect(before()).toBe(false);
    const after = gate.begin();
    expect(after()).toBe(true);
    expect(before()).toBe(false);
  });
});
