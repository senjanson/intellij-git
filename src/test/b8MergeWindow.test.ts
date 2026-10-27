import { describe, expect, it } from "vitest";
import type { MergeViewerInit } from "../merge/protocol";

import * as viewer from "../webview/merge/titles";
import * as dialog from "../webview/merge/titles";

const init = (titles: [string, string, string]) => ({ path: "src/app.ts", titles }) as MergeViewerInit;

describe("merge window titles (E-12, GitDefaultMergeDialogCustomizer)", () => {
  it("bolds the branch of 'Changes from' and puts a lock before the read-only sides", () => {
    const html = viewer.paneTitlesHtml(init(["Changes from main", "Result", "Changes from feature"]), true);
    expect(html).toContain('<span class="codicon codicon-lock mv-title-lock"></span>Changes from <b>main</b>');
    expect(html).toContain("Changes from <b>feature</b>");
    // "Result" then the file name in gray, without a lock.
    expect(html).toContain('Result<span class="mv-title-file">app.ts</span>');
    expect(html.match(/codicon-lock/g)).toHaveLength(2);
    // Binary sides (ij/editor-ij-m06-img-bin.png) have no lock.
    expect(viewer.paneTitlesHtml(init(["Changes from main", "Result", "Changes from feature"]), false)).not.toContain("codicon-lock");
  });

  it("bolds the names of the rebase and cherry-pick titles and escapes them", () => {
    expect(viewer.emphasizedTitleHtml("Rebasing 1a2b3c4d from topic")).toBe("Rebasing <b>1a2b3c4d</b> from <b>topic</b>");
    expect(viewer.emphasizedTitleHtml("Already rebased commits and commits from main")).toBe("Already rebased commits and commits from <b>main</b>");
    expect(viewer.emphasizedTitleHtml("Local Changes")).toBe("Local Changes");
    expect(viewer.emphasizedTitleHtml("Changes from <x>")).toBe("Changes from <b>&lt;x&gt;</b>");
  });
});

describe("Conflicts dialog description (E-24)", () => {
  it("bolds the branches of the merge and rebase descriptions, not the commit details", () => {
    expect(dialog.descriptionHtml("Merging branch feature into branch main")).toBe("Merging branch <b>feature</b> into branch <b>main</b>");
    expect(dialog.descriptionHtml("Rebasing branch topic onto branch main, revision 1a2b3c4d. Current commit 5e6f7a8b made by A:\nfix branch x"))
      .toBe("Rebasing branch <b>topic</b> onto branch <b>main</b>, revision <b>1a2b3c4d</b>. Current commit 5e6f7a8b made by A:\nfix branch x");
    expect(dialog.descriptionHtml("Merging branch a into diverging branches")).toBe("Merging branch <b>a</b> into diverging branches");
  });
});
