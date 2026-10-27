/**
 * Vcs.ReformatCommitMessage (ReformatCommitMessageAction, ⌥⌘L / Ctrl+Alt+L in the commit
 * message): every enabled commit message inspection that can reformat applies its fix —
 * SubjectBodySeparationInspection adds the blank line after the subject, BodyLimitInspection
 * wraps the body at the right margin. Both are off by default (CommitMessageInspectionProfile).
 */
export interface CommitMessageInspections {
  /** "Blank line between subject and body". */
  subjectBodySeparation: boolean;
  /** "Limit body line" with its "Right margin" (BodyLimitInspection.RIGHT_MARGIN, 72). */
  bodyLimit: boolean;
  bodyRightMargin: number;
}

export const DEFAULT_COMMIT_MESSAGE_INSPECTIONS: CommitMessageInspections = {
  subjectBodySeparation: false,
  bodyLimit: false,
  bodyRightMargin: 72,
};

/** ReformatCommitMessageAction.update: enabled when an enabled inspection finds a problem. */
export function canReformatCommitMessage(message: string, inspections: CommitMessageInspections): boolean {
  return reformatCommitMessage(message, inspections) !== message;
}

/**
 * LineWrappingUtil.doWrapLongLinesIfNecessary for one line: breaks after the last whitespace
 * that keeps the line within the margin; continuation lines keep the line's indent.
 */
export function wrapLine(line: string, margin: number): string[] {
  const indent = /^[ \t]*/.exec(line)![0];
  const result: string[] = [];
  let rest = line;
  while (rest.length > margin) {
    let breakAt = -1;
    for (let index = Math.min(margin, rest.length - 1); index > indent.length; index--) {
      if (/[ \t]/.test(rest[index - 1]) && !/[ \t]/.test(rest[index])) {
        breakAt = index;
        break;
      }
    }
    if (breakAt < 0) break;
    result.push(rest.slice(0, breakAt));
    rest = indent + rest.slice(breakAt);
  }
  result.push(rest);
  return result;
}

export function reformatCommitMessage(message: string, inspections: CommitMessageInspections): string {
  let lines = message.split("\n");
  // SubjectBodySeparationInspection.AddBlankLineQuickFix: a blank line before a non-empty line 1.
  if (inspections.subjectBodySeparation && lines.length > 1 && lines[1].trim() !== "") {
    lines = [lines[0], "", ...lines.slice(1)];
  }
  // BodyLimitInspection.WrapLineQuickFix on the body (from line 1).
  if (inspections.bodyLimit && lines.length > 1) {
    const margin = Math.max(1, inspections.bodyRightMargin);
    lines = [lines[0], ...lines.slice(1).flatMap((line) => wrapLine(line, margin))];
  }
  return lines.join("\n");
}
