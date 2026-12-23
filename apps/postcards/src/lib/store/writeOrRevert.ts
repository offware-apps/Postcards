import { translate } from "../i18n/core";
import { useSettings } from "./useSettings";
import { useToast } from "./useToast";

// The visit, trip and story stores show an edit before IndexedDB stores it. When
// the write then fails (storage full, or iOS dropping the database connection
// while the app was in the background), the screen must go back to what is
// stored, and say so, or the edit looks saved and is gone after a reload.

/**
 * What one store `set()` did to one record: `before` is the record it replaced
 * (absent: the set added it), `after` the record it put in the list (absent:
 * the set removed it).
 */
export interface RecordChange<T> {
  before?: T;
  after?: T;
}

/**
 * Run a store's IndexedDB write. If it fails, call `revert` and show a toast
 * that the change was not saved. The error goes no further: callers fire these
 * writes with `void`, where a rethrow would be an unhandled rejection. Resolves
 * to whether the write landed.
 */
export async function writeOrRevert(
  write: () => Promise<unknown>,
  revert: () => void,
): Promise<boolean> {
  try {
    await write();
    return true;
  } catch {
    revert();
    useToast.getState().show(translate(useSettings.getState().locale, "storage.saveFailed"));
    return false;
  }
}

// A refused version that a later set replaced before the refusal came back,
// mapped to the version the disk holds under it (undefined: none, it was an
// add). Should the later write be refused too, its `before` is that refused
// version, and the revert puts back the stored one instead.
const storedUnder = new WeakMap<object, unknown>();

/** The version the disk holds for `record`: `record` itself, unless a refused
 *  write left it on screen only. */
function storedVersion<T extends object>(record: T | undefined): T | undefined {
  while (record && storedUnder.has(record)) record = storedUnder.get(record) as T | undefined;
  return record;
}

/**
 * `list` with each record in `changes` put back as the disk holds it: an added
 * record taken out, a removed one put back at the end, an edited one given its
 * earlier version. A record that is no longer the object `after` names, because
 * a later set edited, removed or re-added it, stays as it is: that later write
 * decides it. Every other record stays as it is, so a write to another record
 * that landed meanwhile survives.
 */
export function revertRecords<T extends object>(
  list: T[],
  idOf: (record: T) => string,
  changes: RecordChange<T>[],
): T[] {
  const inList = new Map<string, T>();
  for (const record of list) inList.set(idOf(record), record);
  // What each change still in place puts back, by id (undefined: take it out).
  const putBack = new Map<string, T | undefined>();
  for (const change of changes) {
    const record = change.before ?? change.after;
    if (!record) continue;
    const id = idOf(record);
    if (inList.get(id) === change.after) putBack.set(id, storedVersion(change.before));
    else if (change.after) storedUnder.set(change.after, storedVersion(change.before));
  }
  const out: T[] = [];
  for (const record of list) {
    const id = idOf(record);
    const kept = putBack.has(id) ? putBack.get(id) : record;
    if (kept) out.push(kept);
  }
  // Removed by the change and not re-added since: put it back at the end.
  for (const [id, back] of putBack) if (!inList.has(id) && back) out.push(back);
  return out;
}
