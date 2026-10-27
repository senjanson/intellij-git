import type { MergeViewerInit } from "../../merge/protocol";

/** HTML of the merge window and Conflicts dialog titles (no DOM access, unit tested). */

function escapeHtml(value: string): string {
  return value.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;").replace(/"/g, "&quot;");
}

/**
 * The branch, revision and commit names GitDefaultMergeDialogCustomizer makes bold
 * (merge.dialog.diff.*.label.text with text(…).bold()).
 */
const TITLE_EMPHASIS: RegExp[] = [
  /^(Rebasing )(.+)( from )(.+)$/,
  /^(Your version, branch )(.+)$/,
  /^(Already rebased commits and commits from )(.+)$/,
  /^(Changes from cherry-pick )(.+)$/,
  /^(Changes from branch )([^,]+)(, revision )(.+)$/,
  /^(Changes from branch )(.+)$/,
  /^(Changes from )(.+)$/,
];

export function emphasizedTitleHtml(title: string): string {
  for (const pattern of TITLE_EMPHASIS) {
    const match = pattern.exec(title);
    if (!match) continue;
    // Odd groups are the message text, even groups the bold names.
    return match.slice(1).map((part, index) => (index % 2 === 1 ? `<b>${escapeHtml(part)}</b>` : escapeHtml(part))).join("");
  }
  return escapeHtml(title);
}

/**
 * ij/editor-ij-m04-merge-window.png: a lock before the read-only sides (DiffUtil read-only
 * title), and "Result" followed by the file name in gray. Binary sides have no lock.
 */
export function paneTitlesHtml(init: MergeViewerInit, readOnlyLock: boolean, sideLocks?: [boolean, boolean, boolean]): string {
  // HEAD | Staged | Local (ij/c12-ij-three.png): only the read-only HEAD side has the lock.
  const lockOf = (index: 0 | 2) => ((sideLocks ? sideLocks[index] : readOnlyLock) ? '<span class="codicon codicon-lock mv-title-lock"></span>' : "");
  // merge.dialog.customizer.show.details.link.label at the right of the title.
  const details = (index: 0 | 2) => (init.details?.[index === 0 ? 0 : 1] ? `<a href="#" class="mv-title-details" data-details="${index}">Show Details</a>` : "");
  const side = (title: string, index: 0 | 2) => details(index)
    ? `<div class="mv-title" title="${escapeHtml(title)}">${lockOf(index)}<span class="mv-title-text">${emphasizedTitleHtml(title)}</span>${details(index)}</div>`
    : `<div class="mv-title" title="${escapeHtml(title)}">${lockOf(index)}${emphasizedTitleHtml(title)}</div>`;
  const fileName = init.path.slice(init.path.lastIndexOf("/") + 1);
  return `
        <div class="mv-titles">
          ${side(init.titles[0], 0)}
          <div class="mv-title-gap"></div>
          <div class="mv-title" title="${escapeHtml(init.titles[1])}">${escapeHtml(init.titles[1])}<span class="mv-title-file">${escapeHtml(fileName)}</span></div>
          <div class="mv-title-gap"></div>
          ${side(init.titles[2], 2)}
        </div>`;
}

/**
 * GitDefaultMergeDialogCustomizer.getMultipleFileMergeDescription: the branch and revision names are
 * bold (merge.dialog.description.merge / rebase.* with text(…).bold()); the commit details after
 * "Current commit" stay plain.
 */
export function descriptionHtml(description: string): string {
  const cut = description.search(/\. Current commit |\n/);
  const head = cut < 0 ? description : description.slice(0, cut);
  const tail = cut < 0 ? "" : description.slice(cut);
  const bold = escapeHtml(head).replace(/\b(branch |onto |revision )(?!branch |diverging )([^\s,]+)/g, "$1<b>$2</b>");
  return bold + escapeHtml(tail);
}

