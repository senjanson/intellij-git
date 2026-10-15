import type * as vscode from "vscode";
import type { BranchFavorites } from "../types";

/**
 * IntelliJ GitBranchManager / DvcsBranchManager: favorite refs per
 * repository and ref type. `master`/`main` and `origin/master`/`origin/main`
 * are predefined favorites; unmarking one of them is remembered as an
 * exclusion. Stored in the workspace state, like IntelliJ's workspace file.
 */
type StoredFavorites = { favorites: BranchFavorites; excluded: BranchFavorites };

const STORAGE_KEY = "intellijGit.branchFavorites";

const PREDEFINED_FAVORITES: BranchFavorites = {
  local: ["master", "main"],
  remote: ["origin/master", "origin/main"],
  tag: [],
};

let storage: vscode.Memento | undefined;
// Used until activation provides the workspace state (and in tests).
const memoryStorage = new Map<string, StoredFavorites>();

export function initBranchFavorites(memento: vscode.Memento): void {
  storage = memento;
}

function emptyFavorites(): BranchFavorites {
  return { local: [], remote: [], tag: [] };
}

function readAll(): Record<string, StoredFavorites> {
  if (!storage) return Object.fromEntries(memoryStorage);
  return storage.get<Record<string, StoredFavorites>>(STORAGE_KEY) ?? {};
}

function read(root: string): StoredFavorites {
  const stored = readAll()[root];
  return {
    favorites: { ...emptyFavorites(), ...stored?.favorites },
    excluded: { ...emptyFavorites(), ...stored?.excluded },
  };
}

async function write(root: string, value: StoredFavorites): Promise<void> {
  if (!storage) {
    memoryStorage.set(root, value);
    return;
  }
  await storage.update(STORAGE_KEY, { ...readAll(), [root]: value });
}

export function isFavoriteRef(root: string, type: keyof BranchFavorites, name: string): boolean {
  const { favorites, excluded } = read(root);
  if (favorites[type].includes(name)) return true;
  if (excluded[type].includes(name)) return false;
  return PREDEFINED_FAVORITES[type].includes(name);
}

/** The favorites among the given refs (predefined ones included). */
export function getFavoriteRefs(root: string, refs: BranchFavorites): BranchFavorites {
  const result = emptyFavorites();
  for (const type of Object.keys(result) as Array<keyof BranchFavorites>) {
    result[type] = refs[type].filter((name) => isFavoriteRef(root, type, name));
  }
  return result;
}

/** DvcsBranchManager.setFavorite; returns the new favorite state. */
export async function setFavoriteRef(
  root: string,
  type: keyof BranchFavorites,
  name: string,
  favorite: boolean,
): Promise<boolean> {
  const value = read(root);
  const predefined = PREDEFINED_FAVORITES[type].includes(name);
  value.favorites[type] = value.favorites[type].filter((candidate) => candidate !== name);
  value.excluded[type] = value.excluded[type].filter((candidate) => candidate !== name);
  if (favorite && !predefined) value.favorites[type].push(name);
  if (!favorite && predefined) value.excluded[type].push(name);
  await write(root, value);
  return favorite;
}

export function toggleFavoriteRef(root: string, type: keyof BranchFavorites, name: string): Promise<boolean> {
  return setFavoriteRef(root, type, name, !isFavoriteRef(root, type, name));
}
