import { post, showMessageDialog } from "./common";
import { initConflictsDialog } from "./conflictsDialog";
import { initMergeViewer } from "./mergeViewer";

declare global {
  interface Window {
    __IG_MERGE_MODE__?: "conflicts" | "viewer";
  }
}

const root = document.getElementById("root")!;
if (window.__IG_MERGE_MODE__ === "viewer") initMergeViewer(root);
else initConflictsDialog(root);

// Confirmations the extension asks for (MessageDialogBuilder.yesNo(...).ask()).
window.addEventListener("message", (event) => {
  const message = event.data;
  if (message?.type !== "confirm") return;
  const { id, ...request } = message.request;
  void showMessageDialog(request).then((ok) => post({ type: "confirm-result", id, ok }));
});

post({ type: "ready" });
