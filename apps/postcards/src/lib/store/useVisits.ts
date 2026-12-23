import { create } from "zustand";
import {
  backfillUpdatedAt,
  calendarDayOrNull,
  editedDate,
  groupByPlace,
  isCalendarDay,
  joinPlace,
  MAX_PHOTOS_PER_VISIT,
  normalizeVisitPhotos,
  placeKey,
  stampDeletion,
  stampNow,
} from "../schema/helpers";
import type { Photo, PlaceRef, Visit } from "../schema/models";
import { sanitizeText } from "../schema/sanitize";
import * as db from "../db/visitsDb";
import { stampPlaceCoords } from "../reference/placeCoords";
import { canonicalJson } from "../sync/merge";
import { uuid } from "./uuid";
import { revertRecords, writeOrRevert, type RecordChange } from "./writeOrRevert";

/** Now, as the ISO stamp written to `updatedAt` on every mutating path (spec 013). */

/**
 * Pure dedupe/upsert: at most one visit per (kind, id) (FR-015).
 * Re-logging a place updates the existing record instead of duplicating.
 * Exported for unit testing without IndexedDB.
 */
export function dedupeUpsert(list: Visit[], visit: Visit): Visit[] {
  const key = placeKey(visit.place);
  const idx = list.findIndex((v) => placeKey(v.place) === key);
  if (idx === -1) return [...list, visit];
  const next = list.slice();
  next[idx] = { ...visit, visitId: list[idx]!.visitId, addedAt: list[idx]!.addedAt };
  return next;
}

/** The startup read in flight: a second load() while it runs shares it. */
let reading: Promise<void> | null = null;

/**
 * The given records, one per place: two of one place, which earlier builds
 * could store, are joined (joinPlace) as the import and a sync join them.
 * Returns them (`visits`), with the records the joins made (`joined`) and those
 * they replaced (`replaced`), for the disk.
 */
function joinEachPlace(records: Visit[]): { visits: Visit[]; joined: Visit[]; replaced: Visit[] } {
  const byPlace = groupByPlace(records);
  if (byPlace.size === records.length) return { visits: records, joined: [], replaced: [] };
  const visits: Visit[] = [];
  const joined: Visit[] = [];
  const replaced: Visit[] = [];
  for (const group of byPlace.values()) {
    const { joined: record, others } = joinPlace(group);
    visits.push(record);
    if (others.length) {
      joined.push(record);
      replaced.push(...others);
    }
  }
  return { visits, joined, replaced };
}

export function findByPlace(list: Visit[], place: Pick<PlaceRef, "kind" | "id">): Visit | undefined {
  const key = placeKey(place);
  return list.find((v) => placeKey(v.place) === key);
}

/**
 * O(1) placeKey → Visit lookups for hot paths that would otherwise scan the
 * whole list per row (Zustand re-runs every subscribed selector on every
 * set(), so hundreds of mounted per-place selectors each paid a linear scan).
 * Cached by array identity: the store replaces `visits` immutably on every
 * set(), so the array reference is a valid cache key, and the WeakMap lets
 * superseded indexes be collected with their arrays.
 */
const idxCache = new WeakMap<Visit[], Map<string, Visit>>();
export function visitIndex(list: Visit[]): Map<string, Visit> {
  let m = idxCache.get(list);
  if (!m) {
    m = new Map(list.map((v) => [placeKey(v.place), v]));
    idxCache.set(list, m);
  }
  return m;
}

/** Today as a local YYYY-MM-DD — the default "visited on" for a new visit. */
export function todayISO(): string {
  const d = new Date();
  const mm = String(d.getMonth() + 1).padStart(2, "0");
  const dd = String(d.getDate()).padStart(2, "0");
  return `${d.getFullYear()}-${mm}-${dd}`;
}

interface VisitsState {
  visits: Visit[];
  loaded: boolean;
  load: () => Promise<void>;
  // Each write below resolves to false, an add to null, when the device refused
  // it: writeOrRevert has then put the list back and shown why. A call with
  // nothing to write resolves to true.
  addVisit: (input: {
    place: PlaceRef;
    date?: string | null;
    note?: string | null;
    status?: Visit["status"];
    favorite?: boolean;
  }) => Promise<Visit | null>;
  removeVisit: (visitId: string) => Promise<boolean>;
  /** "+" semantics: none -> visited; wishlist -> becomes visited; visited -> removed. */
  toggleVisit: (place: PlaceRef) => Promise<boolean>;
  /** "⚑" semantics: none -> wishlist; wishlist -> removed; visited -> untouched. */
  toggleWish: (place: PlaceRef) => Promise<boolean>;
  /** "★" on an existing record (visited or wishlist); on a place with none, adds
   *  it to the want-list starred. */
  toggleFavorite: (place: PlaceRef) => Promise<boolean>;
  /** Append a photo to a visit's gallery. */
  addPhoto: (visitId: string, photo: Photo) => Promise<boolean>;
  /** Append several photos in ONE write — a multi-photo pick must not re-put
   *  the whole (multi-MB) record once per photo. */
  addPhotos: (visitId: string, photos: Photo[]) => Promise<boolean>;
  /** Remove the photo at `index` from a visit's gallery. */
  removePhoto: (visitId: string, index: number) => Promise<boolean>;
  /** Set (or clear, with null) the caption on the photo at `index`. */
  setPhotoCaption: (visitId: string, index: number, caption: string | null) => Promise<boolean>;
  /** Set or clear the visit's own date and/or note (FR-002). */
  setDetails: (
    visitId: string,
    details: { date?: string | null; note?: string | null; folder?: string | null },
  ) => Promise<boolean>;
  /** Put ONE visit back (single-record undo): upsert by visitId, one write,
   *  never a rewrite of the entire visits table. */
  restoreVisit: (visit: Visit) => Promise<boolean>;
  /** Merge imported places into the existing visits, upserting by (kind,id):
   *  a NON-destructive add (trips, stories, and any place not in the file are
   *  untouched; an existing place keeps its photos/note/addedAt, and, as the
   *  file may be older than the last edits, its visited status, star and date).
   *  Returns how many were added vs already there. */
  mergeVisits: (
    incoming: { place: PlaceRef; status: Visit["status"]; favorite?: boolean; date?: string | null }[],
  ) => Promise<{ added: number; updated: number } | null>;
}

export const useVisits = create<VisitsState>((set, get) => ({
  visits: [],
  loaded: false,
  async load() {
    // A second call while a read runs (the app start, then "Sync now") shares it.
    reading ??= (async () => {
      // Migrate any legacy single-photo records into the `photos` gallery, and
      // backfill `updatedAt` from `addedAt` for records made before sync existed.
      const dbVisits = (await db.loadOrEmpty(db.getAllVisits))
        .map(normalizeVisitPhotos)
        .map(backfillUpdatedAt);
      const { visits, joined, replaced } = joinEachPlace(dbVisits);
      // Put the joined records on disk in place of the ones they replace, each
      // of those tombstoned as of now, as an unmark and a sync's own join do
      // (replaceJoinedVisits), so neither the next read nor a copy another
      // device holds brings one back. Best-effort, like the read's own
      // migration: on a failure nothing is written, and the next read joins
      // again.
      if (joined.length) {
        try {
          await db.replaceJoinedVisits(joined, replaced);
        } catch {
          /* a failed write must not stop the app from opening */
        }
      }
      // Only now, so nothing in memory or on disk changes under the read or its
      // write: until `loaded`, the controls that write a visit with no record
      // shown are inert (the map card, the toggles, the search ＋, Add place,
      // Import, Erase), and those that act on a shown record have none, the
      // list being empty until this set.
      set({ visits, loaded: true });
    })().finally(() => {
      reading = null;
    });
    return reading;
  },
  async addVisit({ place, date = null, note = null, status = "visited", favorite = false }) {
    // A date that is no real YYYY-MM-DD reads as none, so the stored or today's date applies.
    date = calendarDayOrNull(date);
    const existing = findByPlace(get().visits, place);
    // Stamp coordinates onto the record now, while the place is fresh from the
    // in-memory gazetteer — so it can be mapped later without it (published
    // sites, the portable file, a device on the top-10k bundle only).
    place = stampPlaceCoords(place);
    // A caller may rebuild the place without coordinates (the map card does, from
    // a tap): the stored ones stay, since a custom pin has no gazetteer entry to
    // re-stamp from. The stored place's other fields (a typed population) stay too,
    // and any field the incoming place carries still replaces; lat and lon are set
    // last so a `lat: undefined` key on the incoming place cannot overwrite them.
    const prior = existing?.place;
    if (place.lat == null && prior?.lat != null && prior.lon != null) {
      place = { ...prior, ...place, lat: prior.lat, lon: prior.lon };
    }
    const visit: Visit = {
      visitId: existing?.visitId ?? uuid(),
      place,
      status,
      favorite: existing?.favorite ?? favorite,
      // A place marked visited defaults to visited TODAY — usually true, one
      // less thing to fill in, and editable on the place page.
      date: date ?? existing?.date ?? (status === "visited" ? todayISO() : null),
      note: note ?? existing?.note ?? null,
      photos: existing?.photos ?? [], // keep the gallery across re-logs/status changes
      ...(existing?.folder ? { folder: existing.folder } : {}), // and the folder; no key without one
      addedAt: existing?.addedAt ?? new Date().toISOString(),
      updatedAt: stampNow(), // addedAt is immutable; updatedAt moves on every write
    };
    set({ visits: dedupeUpsert(get().visits, visit) });
    // A re-logged place is stored as a copy of `visit`: name the object the list holds.
    const after = existing ? get().visits.find((v) => v.visitId === visit.visitId) : visit;
    const saved = await writeOrRevertVisits(
      () => db.putVisit(visit),
      [{ before: existing, after }],
    );
    return saved ? visit : null;
  },
  async removeVisit(visitId) {
    const gone = get().visits.find((v) => v.visitId === visitId);
    set({ visits: get().visits.filter((v) => v.visitId !== visitId) });
    const deleted = await writeOrRevertVisits(() => db.deleteVisit(visitId), [{ before: gone }]);
    if (!deleted) return false;
    // Record a tombstone so the deletion propagates on sync instead of the record
    // being re-added by a device that still holds it (spec 013, FR-009). The
    // record is off the disk by now, so the removal holds until the next sync,
    // which finds no tombstone and takes the record back from the synced copy,
    // which still holds it. A refused tombstone shows no toast, which would replace the
    // screen's Removed toast and its Undo.
    await db.putTombstone("visit", visitId, stampDeletion(gone)).catch(() => {});
    return true;
  },
  async toggleVisit(place) {
    const existing = findByPlace(get().visits, place);
    if (existing && existing.status === "visited") return get().removeVisit(existing.visitId);
    return (await get().addVisit({ place, status: "visited" })) !== null;
  },
  async toggleWish(place) {
    const existing = findByPlace(get().visits, place);
    if (!existing) return (await get().addVisit({ place, status: "wishlist" })) !== null;
    if (existing.status === "wishlist") return get().removeVisit(existing.visitId);
    // Already visited: wishing is a no-op — you've been there.
    return true;
  },
  async toggleFavorite(place) {
    const existing = findByPlace(get().visits, place);
    // A star on a place with no record puts it on the want-list, starred.
    if (!existing) return (await get().addVisit({ place, status: "wishlist", favorite: true })) !== null;
    const updated: Visit = { ...existing, favorite: !existing.favorite, updatedAt: stampNow() };
    set({ visits: get().visits.map((v) => (v.visitId === updated.visitId ? updated : v)) });
    return writeOrRevertVisits(() => db.putVisit(updated), [{ before: existing, after: updated }]);
  },
  async addPhoto(visitId, photo) {
    return get().addPhotos(visitId, [photo]);
  },
  async addPhotos(visitId, photos) {
    const existing = get().visits.find((v) => v.visitId === visitId);
    if (!existing || photos.length === 0) return true;
    // Bound the gallery so an export can never exceed the schema's photos cap (which
    // would make buildFile's self-validation throw and block backup entirely).
    const room = MAX_PHOTOS_PER_VISIT - (existing.photos?.length ?? 0);
    if (room <= 0) return true;
    const updated: Visit = {
      ...existing,
      photos: [...(existing.photos ?? []), ...photos.slice(0, room)],
      updatedAt: stampNow(),
    };
    set({ visits: get().visits.map((v) => (v.visitId === visitId ? updated : v)) });
    return writeOrRevertVisits(() => db.putVisit(updated), [{ before: existing, after: updated }]);
  },
  async removePhoto(visitId, index) {
    const existing = get().visits.find((v) => v.visitId === visitId);
    if (!existing?.photos) return true;
    const updated: Visit = {
      ...existing,
      photos: existing.photos.filter((_, i) => i !== index),
      updatedAt: stampNow(),
    };
    set({ visits: get().visits.map((v) => (v.visitId === visitId ? updated : v)) });
    return writeOrRevertVisits(() => db.putVisit(updated), [{ before: existing, after: updated }]);
  },
  async setPhotoCaption(visitId, index, caption) {
    const existing = get().visits.find((v) => v.visitId === visitId);
    if (!existing?.photos?.[index]) return true;
    const photos = existing.photos.map((p, i) =>
      i === index ? { ...p, caption: caption?.trim() ? caption.trim() : null } : p,
    );
    const updated: Visit = { ...existing, photos, updatedAt: stampNow() };
    set({ visits: get().visits.map((v) => (v.visitId === visitId ? updated : v)) });
    return writeOrRevertVisits(() => db.putVisit(updated), [{ before: existing, after: updated }]);
  },
  async setDetails(visitId, details) {
    const existing = get().visits.find((v) => v.visitId === visitId);
    if (!existing) return true;
    const updated: Visit = {
      ...existing,
      // Only the fields the caller passed change; text is sanitized like the
      // portable file would on import (inert data, same caps).
      // A date that is no real YYYY-MM-DD (a five-digit year from <input type=date>
      // fails every export) keeps the stored one. Empty still clears.
      ...(details.date !== undefined
        ? { date: editedDate(details.date, existing.date, isCalendarDay) }
        : {}),
      ...(details.note !== undefined
        ? { note: details.note?.trim() ? sanitizeText(details.note, 2000) : null }
        : {}),
      // Folder: a sanitized value groups the place; an empty one clears the key
      // (undefined) so the record round-trips like a folder-less one.
      ...(details.folder !== undefined
        ? { folder: details.folder?.trim() ? sanitizeText(details.folder, 80) : undefined }
        : {}),
      updatedAt: stampNow(),
    };
    set({ visits: get().visits.map((v) => (v.visitId === visitId ? updated : v)) });
    return writeOrRevertVisits(() => db.putVisit(updated), [{ before: existing, after: updated }]);
  },
  async restoreVisit(visit) {
    // Undo of a delete/photo-remove: bump `updatedAt` so the revived record wins
    // over its own tombstone on the next merge (an edit newer than a delete
    // revives), and clear that tombstone so the restore is clean.
    const restored: Visit = { ...visit, updatedAt: stampNow() };
    const previous = get().visits.find((v) => v.visitId === restored.visitId);
    set({
      visits: previous
        ? get().visits.map((v) => (v.visitId === restored.visitId ? restored : v))
        : [...get().visits, restored],
    });
    const put = await writeOrRevertVisits(
      () => db.putVisit(restored),
      [{ before: previous, after: restored }],
    );
    if (!put) return false;
    // A place marked again since the removal holds other records of its own: the
    // undo puts the removed record back whole, so those go, tombstoned as a removal
    // is, once the restored one is on the disk. One place keeps one record.
    const key = placeKey(restored.place);
    const others = get().visits.filter((v) => v.visitId !== restored.visitId && placeKey(v.place) === key);
    for (const v of others) await get().removeVisit(v.visitId);
    // The record is on the disk by now, newer than its tombstone, so a failed
    // tombstone delete puts nothing back; the toast still shows.
    return writeOrRevert(
      () => db.deleteTombstone("visit", restored.visitId),
      () => {},
    );
  },
  async mergeVisits(incoming) {
    const byKey = new Map(get().visits.map((v) => [placeKey(v.place), v]));
    // Each touched place as it was before the merge. A file can name a place
    // twice, so only its first touch is kept.
    const beforeMerge = new Map<string, Visit | undefined>();
    const touched: Visit[] = [];
    let added = 0;
    let updated = 0;
    for (const raw of incoming) {
      // A refused date reads as none: a new place gets none, a known one keeps its own.
      const item = { ...raw, date: calendarDayOrNull(raw.date) };
      const key = placeKey(item.place);
      const existing = byKey.get(key);
      if (!beforeMerge.has(key)) beforeMerge.set(key, existing);
      if (existing) {
        const next: Visit = {
          ...existing,
          // The import's place replaces the stored one, except that a coordinate or
          // population it lacks stays as stored, and a coordinate neither has comes
          // from the loaded reference data.
          place: stampPlaceCoords({
            ...item.place,
            ...(item.place.lat == null && existing.place.lat != null ? { lat: existing.place.lat } : {}),
            ...(item.place.lon == null && existing.place.lon != null ? { lon: existing.place.lon } : {}),
            ...(item.place.population == null && existing.place.population != null
              ? { population: existing.place.population }
              : {}),
          }),
          // An older file must not undo a later edit: it marks a wishlist place
          // visited, adds a star and fills an empty date, never the reverse.
          status: existing.status === "visited" ? "visited" : item.status,
          favorite: existing.favorite || (item.favorite ?? false),
          date: existing.date ?? item.date,
          updatedAt: stampNow(),
        };
        updated++;
        // A row that changes nothing writes nothing: a new stamp would win the next
        // sync over an edit made on another device.
        if (canonicalJson({ ...next, updatedAt: existing.updatedAt }) === canonicalJson(existing)) continue;
        byKey.set(key, next);
        touched.push(next);
      } else {
        const at = new Date().toISOString();
        const next: Visit = {
          visitId: uuid(),
          place: stampPlaceCoords(item.place), // a reference place from a row has none: add the loaded data's
          status: item.status,
          favorite: item.favorite ?? false,
          date: item.date ?? null,
          note: null,
          photos: [],
          addedAt: at,
          updatedAt: at,
        };
        byKey.set(key, next);
        touched.push(next);
        added++;
      }
    }
    set({ visits: [...byKey.values()] });
    // A place no row changed is no change to put back.
    const changes = [...beforeMerge]
      .map(([key, before]) => ({ before, after: byKey.get(key) }))
      .filter(({ before, after }) => before !== after);
    // Only the places the file touched: a rewrite of the whole table from memory
    // would drop what another tab wrote since this one last read it.
    const saved = await writeOrRevertVisits(() => db.putVisits(touched), changes);
    return saved ? { added, updated } : null;
  },
}));

/** Run a visits write; if it fails, put back the visits `changes` names as they
 *  were before the change (see writeOrRevert). */
function writeOrRevertVisits(
  write: () => Promise<unknown>,
  changes: RecordChange<Visit>[],
): Promise<boolean> {
  return writeOrRevert(write, () =>
    useVisits.setState({
      visits: revertRecords(useVisits.getState().visits, (v) => v.visitId, changes),
    }),
  );
}
