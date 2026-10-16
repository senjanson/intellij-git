/**
 * What may change the merge result, and when. Kept apart from the viewer so
 * it can be tested without a DOM.
 */
import { EditorState, type Extension } from "@codemirror/state";
import { EditorView } from "@codemirror/view";

/**
 * While the extension saves the result, nothing changes it: typing and
 * commands (read-only, not editable) and any other change, such as a late
 * asynchronous edit (the change filter drops every change).
 */
export function savingLock(saving: boolean): Extension {
  return saving ? [EditorState.readOnly.of(true), EditorView.editable.of(false), EditorState.changeFilter.of(() => false)] : [];
}

/**
 * Input that answers later (the clipboard). Its edit applies only while the
 * result still takes input: once the result is sent to be saved, or the
 * editor goes away, input still on its way is dropped, so the saved result
 * is the one shown when it was sent.
 */
export class AsyncInputGate {
  private generation = 0;

  /** Starts an input; the returned check tells, when it answers, whether it may still apply. */
  begin(): () => boolean {
    const started = this.generation;
    return () => started === this.generation;
  }

  /** The result stops taking the input on its way (sent to be saved, or the editor is disposed). */
  cancelPending(): void {
    this.generation++;
  }
}
