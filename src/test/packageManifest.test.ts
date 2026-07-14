import { describe, expect, it } from "vitest";
import * as fs from "fs";
import * as path from "path";

type PackageManifest = {
  contributes?: {
    commands?: Array<{ command: string }>;
    keybindings?: Array<{
      command: string;
      key: string;
      mac?: string;
      when?: string;
    }>;
  };
};

const projectRoot = path.resolve(__dirname, "../..");
const manifest = JSON.parse(
  fs.readFileSync(path.join(projectRoot, "package.json"), "utf-8"),
) as PackageManifest;
const extensionSource = fs.readFileSync(
  path.join(projectRoot, "src/extension.ts"),
  "utf-8",
);

describe("package manifest", () => {
  it("contributes.commands 与 extension.ts 的 registerCommand 完全一致", () => {
    const declared = (manifest.contributes?.commands ?? [])
      .map(({ command }) => command)
      .sort();
    const registered = Array.from(
      extensionSource.matchAll(
        /(?:registerCommand|registerGitCommand)\(\s*"([^"]+)"/g,
      ),
      (match) => match[1],
    ).sort();

    expect(registered).toEqual(declared);
  });

  it.each([
    ["intellijGit.commit", "ctrl+k", "cmd+k"],
    ["intellijGit.push", "ctrl+shift+k", "cmd+shift+k"],
    ["intellijGit.fetch", "ctrl+t", "cmd+t"],
    ["intellijGit.pull", "ctrl+shift+a", "cmd+shift+a"],
  ])("%s 在工作区内按 IntelliJ 快捷键全局生效", (command, key, mac) => {
    const binding = manifest.contributes?.keybindings?.find(
      (candidate) => candidate.command === command,
    );

    expect(binding).toMatchObject({
      command,
      key,
      mac,
      when: "workspaceFolderCount > 0 && !inputFocus",
    });
  });
});
