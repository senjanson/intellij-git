/**
 * Records keyed by file paths. A plain object has Object.prototype's members: a file at the root
 * named "constructor", "toString" or "__proto__" would read as a function or the prototype instead
 * of "no entry", and `record["__proto__"] = …` would set the prototype instead of adding the file.
 * A record made here has no prototype, so every path is an entry like any other (and JSON.stringify
 * keeps it as before).
 */
export function pathRecord<T>(from?: Readonly<Record<string, T>> | null): Record<string, T> {
  const record = Object.create(null) as Record<string, T>;
  // Own entries only, each set as a data property (no prototype: "__proto__" is a key like the others).
  if (from) for (const key of Object.keys(from)) record[key] = from[key];
  return record;
}

/** The entry of `key` in a record from elsewhere (a message, a file read as JSON): its own entry only, never a prototype's member. */
export function ownEntry<T>(record: Readonly<Record<string, T>> | null | undefined, key: string): T | undefined {
  return record && Object.prototype.hasOwnProperty.call(record, key) ? record[key] : undefined;
}
