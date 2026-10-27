import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { execFileSync } from "child_process";
import * as fs from "fs";
import * as os from "os";
import * as path from "path";
// A namespace import: on the baseline (without these helpers) the other tests still run.
import * as patchFiles from "../git/patchFiles";
import { applyPatchFiles, describePatchFiles, rewritePatchPaths } from "../providers/applyPatch";
import { GitService } from "../git/GitService";

// D20 #8: paths in patch headers are quoted the way Git quotes them (quote.c quote_c_style /
// unquote_c_style): `diff --git`, `---` / `+++`, `rename from/to`, `copy from/to`. A binary
// patch has no `---` / `+++` lines, so the `diff --git` names must be read even when quoted.

const env = { ...process.env, GIT_CONFIG_GLOBAL: "/dev/null", GIT_CONFIG_NOSYSTEM: "1", GIT_EDITOR: ":" };
const git = (cwd: string, args: string[], input?: Buffer | string) =>
  execFileSync("git", args, { cwd, env, input, maxBuffer: 64 * 1024 * 1024 });
const gitText = (cwd: string, args: string[]) => git(cwd, args).toString("utf8");

/** mulberry32: a seeded PRNG, so a failure names its seed. */
function random(seed: number): () => number {
  let state = seed >>> 0;
  return () => {
    state = (state + 0x6d2b79f5) >>> 0;
    let t = state;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

/** Random file name bytes (a byte string): Git's special bytes, spaces, UTF-8 and stray high bytes. */
function randomName(next: () => number, utf8Only: boolean): string {
  const pieces = [
    "\t", "\n", '"', "\\", " ", "\x01", "\x07", "\x08", "\x0b", "\x0c", "\x0d", "\x1b", "\x1f", "\x7f",
    "a", "b", "z", "0", ".", "-", "_", "a/", "b/", "x y", "\\t", "\\\"",
    Buffer.from("é", "utf8").toString("latin1"), Buffer.from("中", "utf8").toString("latin1"), Buffer.from("😀", "utf8").toString("latin1"),
    ...(utf8Only ? [] : ["\x80", "\xe9", "\xff", "\xc3"]),
  ];
  let name = "";
  const length = 1 + Math.floor(next() * 6);
  for (let index = 0; index < length; index++) name += pieces[Math.floor(next() * pieces.length)];
  // Not a directory part, not "." / ".." / ".git": Git refuses those paths.
  name = name.replace(/\//g, "_");
  if (/^\.+$/.test(name) || /^\.git$/i.test(name)) name = `n${name}`;
  return `f${name}`;
}

const bytesOf = (byteString: string) => Buffer.from(byteString, "latin1");

let root: string;
beforeEach(() => {
  root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "d20-quote-")));
});
afterEach(() => fs.rmSync(root, { recursive: true, force: true }));

/** A repository whose index holds `names` (byte strings) with `content`: no file needs to exist. */
function indexRepo(dir: string, names: string[], content: Buffer): void {
  fs.mkdirSync(dir, { recursive: true });
  git(dir, ["init", "-q"]);
  const oid = git(dir, ["hash-object", "-w", "--stdin"], content).toString().trim();
  const records = names.map((name) => Buffer.concat([Buffer.from(`100644 ${oid}\t`), bytesOf(name), Buffer.from([0])]));
  git(dir, ["update-index", "-z", "--index-info"], Buffer.concat(records));
}

describe("unquote_c_style / quote_c_style", () => {
  it("reads every escape Git writes and rejects malformed quoting", () => {
    expect(patchFiles.unquoteCStyle('"a\\tb\\n\\"\\\\\\a\\b\\v\\f\\r\\303\\251"')).toEqual({ value: 'a\tb\n"\\\x07\x08\x0b\x0c\x0d\xc3\xa9', end: 30 });
    expect(patchFiles.unquoteCStyle('"x" rest')).toEqual({ value: "x", end: 3 });
    expect(patchFiles.unquoteCStyle('"\\400"')).toBeUndefined(); // above \377
    expect(patchFiles.unquoteCStyle('"\\q"')).toBeUndefined();
    expect(patchFiles.unquoteCStyle('"open')).toBeUndefined();
    expect(patchFiles.unquoteCStyle("plain")).toBeUndefined();
  });

  it("quotes as Git does: control bytes, quote, backslash, DEL; high bytes only with core.quotePath", () => {
    expect(patchFiles.quoteCStyle("plain name.txt")).toBe("plain name.txt");
    expect(patchFiles.quoteCStyle("t\tab")).toBe('"t\\tab"');
    expect(patchFiles.quoteCStyle('q"\\\x01\x7f')).toBe('"q\\"\\\\\\001\\177"');
    expect(patchFiles.quoteCStyle("\xc3\xa9")).toBe("\xc3\xa9");
    expect(patchFiles.quoteCStyle("\xc3\xa9", true)).toBe('"\\303\\251"');
  });

  it("property: names Git quotes (core.quotePath on and off) are read back byte for byte, and ours are read by git apply", () => {
    for (const seed of [1, 2, 3, 4, 5, 6]) {
      const next = random(seed);
      const names = [...new Set(Array.from({ length: 30 }, () => randomName(next, false)))];
      const dir = path.join(root, `seed-${seed}`);
      // Text and binary contents: a binary patch has no "---" / "+++" lines.
      for (const [kind, content] of [["text", Buffer.from("line\n")], ["binary", Buffer.from([0, 1, 2, 0, 0xff])]] as const) {
        const repo = `${dir}-${kind}`;
        indexRepo(repo, names, content);
        for (const quotePath of ["true", "false"]) {
          const patch = git(repo, ["-c", `core.quotePath=${quotePath}`, "diff", "--cached", "--binary", "--src-prefix=a/", "--dst-prefix=b/"]).toString("latin1");
          const headers = patch.split("\n").filter((line) => line.startsWith("diff --git ")).map((line) => patchFiles.gitHeaderNames(line.slice(11)));
          expect(headers.map((names2) => names2?.b), `seed ${seed} ${kind} quotePath=${quotePath}`).toEqual(
            [...names].sort((a, b) => Buffer.compare(bytesOf(a), bytesOf(b))).map((name) => `b/${name}`));
          expect(headers.map((names2) => names2?.a)).toEqual(headers.map((names2) => `a/${names2!.b.slice(2)}`));
          // Paths as text (the dialog's file list) for the names that are UTF-8.
          const files = patchFiles.readPatchFiles(Buffer.from(patch, "latin1"));
          expect(files).toHaveLength(names.length);
          for (const file of files) {
            const expected = names.find((name) => bytesOf(name).toString("utf8") === file.path);
            expect(expected, `${seed} ${JSON.stringify(file.path)}`).toBeDefined();
            expect(file.status).toBe("added");
          }
        }
        // Our quoting of every name, read by git apply (--numstat -z prints the raw names).
        for (const quoteFully of [false, true]) {
          const ours = names.map((name) => {
            const a = patchFiles.quoteCStyle(`a/${name}`, quoteFully);
            const b = patchFiles.quoteCStyle(`b/${name}`, quoteFully);
            return `diff --git ${a} ${b}\nnew file mode 100644\n--- /dev/null\n+++ ${b}${name.includes(" ") ? "\t" : ""}\n@@ -0,0 +1 @@\n+line\n`;
          }).join("");
          const file = path.join(root, `ours-${seed}-${kind}-${quoteFully}.patch`);
          fs.writeFileSync(file, Buffer.from(ours, "latin1"));
          const numstat = git(repo, ["apply", "--numstat", "-z", file]).toString("latin1").split("\0").filter(Boolean)
            .map((record) => record.replace(/^\d+\t\d+\t/, ""));
          expect(numstat, `seed ${seed} quoteFully=${quoteFully}`).toEqual(names);
          expect(patchFiles.readPatchFiles(Buffer.from(ours, "latin1")).map((patchFile) => patchFile.path)).toEqual(names.map((name) => bytesOf(name).toString("utf8")));
        }
      }
    }
  });

  it("property: renames and copies Git writes are read back (rename from/to, copy from/to)", () => {
    const entry = (oid: string, name: string) => Buffer.concat([Buffer.from(`100644 ${oid}\t`), bytesOf(name), Buffer.from([0])]);
    const decoded = (name: string) => bytesOf(name).toString("utf8");
    for (const seed of [11, 12, 13]) {
      const next = random(seed);
      const names = [...new Set(Array.from({ length: 12 }, () => randomName(next, false)))];
      const repo = path.join(root, `rename-${seed}`);
      fs.mkdirSync(repo, { recursive: true });
      git(repo, ["init", "-q"]);
      // A content of its own per name, so that Git pairs each name with its "-moved" one.
      const oids = names.map((_, index) => git(repo, ["hash-object", "-w", "--stdin"], Buffer.from(`content ${index}\nline 2\nline 3\nline 4\n`)).toString().trim());
      git(repo, ["update-index", "-z", "--index-info"], Buffer.concat(names.map((name, index) => entry(oids[index], name))));
      git(repo, ["-c", "user.name=T", "-c", "user.email=t@e", "commit", "-qm", "base"]);
      git(repo, ["update-index", "-z", "--force-remove", "--stdin"], Buffer.concat(names.map((name) => Buffer.concat([bytesOf(name), Buffer.from([0])]))));
      git(repo, ["update-index", "-z", "--index-info"], Buffer.concat(names.map((name, index) => entry(oids[index], `${name}-moved`))));
      for (const quotePath of ["true", "false"]) {
        const patch = git(repo, ["-c", `core.quotePath=${quotePath}`, "diff", "--cached", "-M", "--binary"]);
        const files = patchFiles.readPatchFiles(patch);
        expect(files.map((file) => file.status), `seed ${seed} quotePath=${quotePath}`).toEqual(names.map(() => "renamed"));
        expect(files.map((file) => [file.oldPath, file.path]).sort()).toEqual(names.map((name) => [decoded(name), decoded(`${name}-moved`)]).sort());
      }
      git(repo, ["reset", "-q"]);
      git(repo, ["update-index", "-z", "--index-info"], entry(oids[0], `${names[0]}-copy`));
      for (const quotePath of ["true", "false"]) {
        const copy = patchFiles.readPatchFiles(git(repo, ["-c", `core.quotePath=${quotePath}`, "diff", "--cached", "-C", "--find-copies-harder", "--binary"]));
        expect(copy.map(({ path: filePath, oldPath, status }) => ({ filePath, oldPath, status }))).toEqual([
          { filePath: decoded(`${names[0]}-copy`), oldPath: decoded(names[0]), status: "copied" },
        ]);
      }
    }
  });
});

describe("special file names end to end (export → Apply Patch dialog → apply)", () => {
  const names = ["t\tab.txt", 'quo"te.txt', "back\\slash.txt", "spa ce.txt", "é中.txt", "a b\tc \"d\" é.txt"];

  function repoWith(dir: string, files: Record<string, Buffer>): string {
    fs.mkdirSync(dir, { recursive: true });
    git(dir, ["init", "-q"]);
    git(dir, ["config", "user.name", "T"]);
    git(dir, ["config", "user.email", "t@e.com"]);
    for (const [name, content] of Object.entries(files)) fs.writeFileSync(path.join(dir, name), content);
    git(dir, ["add", "-A"]);
    git(dir, ["commit", "-qm", "base", "--allow-empty"]);
    return dir;
  }

  for (const quotePath of [true, false]) {
    it(`text, binary and renames, from the extension and from git with core.quotePath=${quotePath}`, async () => {
      const text = (name: string) => Buffer.from(`one ${name}\ntwo\n`);
      const binary = Buffer.from([0, 1, 2, 3, 0xff, 0, 0x0a]);
      const files: Record<string, Buffer> = {};
      for (const name of names) {
        files[`txt-${name}`] = text(name);
        files[`bin-${name}`] = binary;
        files[`old-${name}`] = Buffer.from(`rename source ${name}\nkeep\nkeep\nkeep\n`);
      }
      const source = repoWith(path.join(root, "source"), files);
      const target = path.join(root, "target");
      git(root, ["clone", "-q", source, target]);
      for (const name of names) {
        fs.writeFileSync(path.join(source, `txt-${name}`), Buffer.from(`ONE ${name}\ntwo\n`));
        fs.writeFileSync(path.join(source, `bin-${name}`), Buffer.from([0, 1, 2, 4, 0xfe, 0, 0x0a, 9]));
        fs.writeFileSync(path.join(source, `new-${name}`), binary);
        git(source, ["mv", `old-${name}`, `moved-${name}`]);
      }
      git(source, ["add", "-A"]);
      const service = new GitService(source);
      // The extension's own patch (core.quotePath=false) and one written by the user's git.
      const patches = [
        await service.createLocalPatch(Object.keys(files).concat(names.flatMap((name) => [`new-${name}`, `moved-${name}`])), { staged: true }),
        git(source, ["-c", `core.quotePath=${quotePath}`, "diff", "--cached", "--binary", "-M"]),
      ];
      for (const patch of patches) {
        const listed = describePatchFiles(target, patch);
        const expected = names.flatMap((name) => [
          { path: `bin-${name}`, status: "modified" }, { path: `moved-${name}`, oldPath: `old-${name}`, status: "renamed" },
          { path: `new-${name}`, status: "added" }, { path: `txt-${name}`, status: "modified" },
        ]);
        expect(listed.map(({ path: filePath, oldPath, status, valid }) => ({ path: filePath, ...(oldPath ? { oldPath } : {}), status, valid })).sort((a, b) => a.path.localeCompare(b.path)))
          .toEqual(expected.map((file) => ({ ...file, valid: true })).sort((a, b) => a.path.localeCompare(b.path)));
        const dir = fs.mkdtempSync(path.join(root, "apply-"));
        git(root, ["clone", "-q", target, dir]);
        await expect(applyPatchFiles(new GitService(dir), patch, listed.map((file) => file.path))).resolves.toEqual([]);
        for (const name of names) {
          for (const file of [`txt-${name}`, `bin-${name}`, `new-${name}`, `moved-${name}`]) {
            expect(fs.readFileSync(path.join(dir, file)).equals(fs.readFileSync(path.join(source, file))), `${quotePath} ${file}`).toBe(true);
          }
          expect(fs.existsSync(path.join(dir, `old-${name}`))).toBe(false);
        }
      }
    });
  }

  it("a binary patch of a file whose name has a tab (no ---/+++ lines) is listed and applies", async () => {
    const name = "tab\tbinary.bin";
    const source = repoWith(path.join(root, "bin-source"), { [name]: Buffer.from([0, 1, 2]) });
    const target = path.join(root, "bin-target");
    git(root, ["clone", "-q", source, target]);
    fs.writeFileSync(path.join(source, name), Buffer.from([0, 1, 3, 0xff]));
    const patch = await new GitService(source).createLocalPatch([name]);
    expect(patch.toString("latin1")).toContain('diff --git "a/tab\\tbinary.bin" "b/tab\\tbinary.bin"\nindex ');
    expect(patch.toString("latin1")).not.toContain("\n--- ");
    expect(describePatchFiles(target, patch)).toEqual([{ path: name, oldPath: undefined, status: "modified", valid: true }]);
    await expect(applyPatchFiles(new GitService(target), patch, [name])).resolves.toEqual([]);
    expect(fs.readFileSync(path.join(target, name))).toEqual(Buffer.from([0, 1, 3, 0xff]));
  });

  it("Change Directory Paths writes the new names quoted as Git quotes them, and git applies them", async () => {
    const patch = Buffer.from([
      'diff --git "a/project/t\\tab \\303\\251.txt" "b/project/t\\tab \\303\\251.txt"',
      "new file mode 100644",
      "--- /dev/null",
      '+++ "b/project/t\\tab \\303\\251.txt"\t',
      "@@ -0,0 +1 @@",
      "+caf\xe9", // a Latin-1 line: kept byte for byte
      "",
    ].join("\n"), "latin1");
    const name = "t\tab é.txt";
    expect(patchFiles.readPatchFiles(patch).map((file) => file.path)).toEqual([`project/${name}`]);
    const rewritten = rewritePatchPaths(patch, new Map([[`project/${name}`, `sub dir/${name}`]]));
    expect(rewritten.toString("latin1")).toContain(`diff --git "a/sub dir/t\\tab ${Buffer.from("é").toString("latin1")}.txt" "b/sub dir/t\\tab ${Buffer.from("é").toString("latin1")}.txt"\n`);
    expect(rewritten.toString("latin1")).toContain("+caf\xe9\n");
    expect(patchFiles.readPatchFiles(rewritten).map((file) => file.path)).toEqual([`sub dir/${name}`]);
    const target = repoWith(path.join(root, "map-target"), {});
    await expect(applyPatchFiles(new GitService(target), rewritten, [`sub dir/${name}`])).resolves.toEqual([]);
    expect(fs.readFileSync(path.join(target, "sub dir", name))).toEqual(Buffer.from("caf\xe9\n", "latin1"));
  });

  it("unquoted names with spaces: the diff --git line is split where both sides name the same path", () => {
    expect(patchFiles.gitHeaderNames("a/x b/y.txt b/x b/y.txt")).toEqual({ a: "a/x b/y.txt", b: "b/x b/y.txt" });
    const files = patchFiles.readPatchFiles("diff --git a/x b/y.txt b/x b/y.txt\nindex 1..2 100644\nGIT binary patch\nliteral 1\nIcmZpX\n\nliteral 1\nIcmZpX\n\n");
    expect(files.map((file) => file.path)).toEqual(["x b/y.txt"]);
  });
});
