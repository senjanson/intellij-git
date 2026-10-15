import { describe, expect, it } from "vitest";
import {
  getFavoriteRefs,
  initBranchFavorites,
  isFavoriteRef,
  setFavoriteRef,
  toggleFavoriteRef,
} from "../git/BranchFavorites";

function memento() {
  const values = new Map<string, unknown>();
  return {
    keys: () => Array.from(values.keys()),
    get: <T>(key: string, fallback?: T) => (values.has(key) ? (values.get(key) as T) : fallback),
    update: async (key: string, value: unknown) => {
      values.set(key, value);
    },
  } as any;
}

describe("BranchFavorites (IntelliJ GitBranchManager)", () => {
  it("treats master/main and origin/master/origin/main as predefined favorites", () => {
    initBranchFavorites(memento());
    expect(isFavoriteRef("/repo", "local", "main")).toBe(true);
    expect(isFavoriteRef("/repo", "local", "master")).toBe(true);
    expect(isFavoriteRef("/repo", "remote", "origin/main")).toBe(true);
    expect(isFavoriteRef("/repo", "remote", "upstream/main")).toBe(false);
    expect(isFavoriteRef("/repo", "local", "feature/x")).toBe(false);
    expect(isFavoriteRef("/repo", "tag", "main")).toBe(false);
  });

  it("remembers unmarking a predefined favorite and marking any other ref, per repository", async () => {
    initBranchFavorites(memento());
    await toggleFavoriteRef("/repo", "local", "main");
    await setFavoriteRef("/repo", "local", "feature/x", true);
    await setFavoriteRef("/repo", "tag", "v1.0", true);

    expect(isFavoriteRef("/repo", "local", "main")).toBe(false);
    expect(isFavoriteRef("/other", "local", "main")).toBe(true);
    expect(getFavoriteRefs("/repo", {
      local: ["main", "feature/x", "feature/y"],
      remote: ["origin/main"],
      tag: ["v1.0", "v2.0"],
    })).toEqual({ local: ["feature/x"], remote: ["origin/main"], tag: ["v1.0"] });

    await toggleFavoriteRef("/repo", "local", "main");
    await toggleFavoriteRef("/repo", "local", "feature/x");
    expect(isFavoriteRef("/repo", "local", "main")).toBe(true);
    expect(isFavoriteRef("/repo", "local", "feature/x")).toBe(false);
  });
});
