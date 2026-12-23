import type { Photo, PlaceRef, Visit } from "./models";
import { canonicalJson } from "../sync/merge";

// Zod-free constants & helpers shared by the always-loaded stores and screens.
// models.ts (the Zod schemas) re-exports everything here, so schema consumers —
// the backup codecs, the generated JSON Schema, tests — keep one import. Startup
// code must import from THIS module instead: importing models.ts for a value
// drags zod (~65 KB min) into the boot chunk, and the only runtime users of the
// schemas are the codecs behind the Export/Import buttons (loaded on demand).

export const FORMAT = "postcards" as const;
// v2 adds the optional top-level `trips` array (travel log). Files stay
// structurally back-compatible (v1 files import unchanged), but the bump means an
// older build opening a v2 file shows the graceful "update the app" prompt rather
// than a cryptic strict-parse error on the unknown `trips` key.
// v3 turns a visit's single `photo` into a `photos` gallery (each with an optional
// caption). Both fields validate, so v1/v2 files import unchanged; new exports write
// `photos`. Older builds opening a v3 file get the same graceful "update" prompt.
// v4 adds the "custom" place kind — a USER-authored point (name + coordinates) for
// places missing from the reference datasets. Reference data stays aggregated;
// custom points are personal data and live only in the user's own file.
// v5 adds the optional top-level `stories` array (Journal — a mini travel blog).
// Files stay structurally back-compatible (v4 files import unchanged), but the bump
// means an older build opening a v5 file shows the graceful "update the app" prompt
// rather than a cryptic strict-parse error on the unknown `stories` key.
// v6 adds device sync (spec 013): an optional `updatedAt` stamp on every user
// record (the newest-wins merge comparator) and an optional top-level `tombstones`
// array (deletion markers). Both are additive & optional, so v1–v5 files import
// unchanged; an older build opening a v6 sync file gets the graceful "update" prompt.
// v7 adds an optional `name` (folder label, e.g. "Japan 2024") on a trip: a short
// label that groups legs and titles a published site. Additive & optional exactly
// like `updatedAt` — never injected on parse — so v1–v6 files import unchanged and
// round-trip byte-identically; an older build opening a v7 file gets the same
// graceful "update" prompt on the (harmless) unknown value only if it were required.
// v8 adds an optional `folder` (label, e.g. "Japan 2024") on a journal story: a short
// label that groups stories in the feed, mirroring a trip's `name`. Additive & optional
// exactly like `name`/`updatedAt` — never injected on parse — so v1–v7 files import
// unchanged and round-trip byte-identically; an older build opening a v8 file gets the
// same graceful "update" prompt.
// v9 adds the same optional `folder` on a VISIT, so places can be grouped under one
// name in the list. Additive & optional, never injected on parse — v1–v8 files import
// unchanged and round-trip byte-identically.
// v10 makes a journal story's `title` and `text` BOTH optional (an image-only entry),
// guarded so a story still needs a title, text, or a photo. A relaxation, so v1–v9
// files still validate; only a file that actually omits a story title needs v10.
// v11 adds an optional ordered `stops` array on a trip (multi-stop journey
// reconstruction, spec 019) and widens a trip's `date` to accept a year (`YYYY`) or
// month (`YYYY-MM`), not only a full day. Both are additive/relaxing: v1–v10 files
// validate and round-trip byte-identically (`stops` has no default, so it is never
// injected on parse; the date regex only accepts MORE). `from`/`to` mirror the
// first/last stop, so an older build reading a v11 multi-stop trip still sees a valid
// `from → to` leg.
// v12 adds Trip.legModes (per-leg transport). It's a new key on a `.strict()`
// object, so an older (≤v11) app would reject a file that carries it — hence the
// bump, which makes such files fail the version guard gracefully instead.
// v13 is the journal redesign (spec 020): a postcard's `place` becomes OPTIONAL
// (you can journal without picking a visited place), plus four additive optional
// fields — `extraPlaces` (an ordered set beyond the primary), `endDate` (a range),
// `tags` (personal mood/weather/free labels), and `tripId` (a link to a
// reconstructed trip). The relaxation keeps v1–v12 files valid; the new `.strict()`
// keys are why the version bumps (an older app rejects a v13 file gracefully).
// v15 adds an optional per-STOP date array on a Trip (`stopDates`, spec 021),
// aligned to `stops`. Additive & optional with no default, so it's never injected:
// v1–v14 trips (no per-stop dates) validate and round-trip byte-identically; a v15
// file carrying stopDates is rejected by an older app via the version guard.
// v14 adds a "station" (railway station) place kind — an additive enum value on the
// `.strict()` PlaceRef, sourced from a named openly-licensed dataset (Wikidata CC0),
// exactly like v4 added "custom". v1–v13 files (no station refs) validate unchanged;
// a v14 file carrying a station is rejected by an older app via the version guard.
export const SCHEMA_VERSION = 15;

/** Most photos one place's gallery may hold (bounds the inline portable file). */
export const MAX_PHOTOS_PER_VISIT = 48;

/** Most characters (code points) one place's note may hold. */
export const MAX_NOTE_LEN = 2000;

/** Most photos one journal story may hold (bounds the inline portable file). */
export const MAX_PHOTOS_PER_STORY = 24;

/** Most places one postcard may reference (primary + extras combined). */
export const MAX_PLACES_PER_STORY = 24;

/** Most tags one postcard may hold, and each tag's max length. */
export const MAX_TAGS_PER_STORY = 24;
export const MAX_TAG_LEN = 40;

/** Stable key used for dedupe: one visit per (kind, id). */
export function placeKey(place: Pick<PlaceRef, "kind" | "id">): string {
  return `${place.kind}:${place.id}`;
}

/** Visits by place (placeKey), each group in list order. */
export function groupByPlace(visits: Visit[]): Map<string, [Visit, ...Visit[]]> {
  const byPlace = new Map<string, [Visit, ...Visit[]]>();
  for (const v of visits) {
    const key = placeKey(v.place);
    const group = byPlace.get(key);
    if (group) group.push(v);
    else byPlace.set(key, [v]);
  }
  return byPlace;
}

const stampOf = (v: Visit): string => v.updatedAt ?? v.addedAt;

/**
 * The notes of one place's records, given newest first, as one: a blank line
 * between them, and a note whose text another one holds adds nothing, so joining
 * again adds nothing either. The portable file refuses a note past MAX_NOTE_LEN,
 * so the end, the oldest text, is cut there. Null when no record has a note.
 */
function joinNotes(notes: (string | null | undefined)[]): string | null {
  let text = "";
  for (const note of notes) {
    if (!note || text.includes(note)) continue;
    text = note.includes(text) ? note : `${text}\n\n${note}`;
    if (text.length <= MAX_NOTE_LEN) continue;
    const chars = Array.from(text);
    if (chars.length > MAX_NOTE_LEN) return chars.slice(0, MAX_NOTE_LEN).join("").trimEnd();
  }
  return text || null;
}

/**
 * The records of one place as one (FR-015). The newest is kept (ties by visitId,
 * so every device picks the same one), with the others' photos added until the
 * gallery holds MAX_PHOTOS_PER_VISIT (the rest are dropped), the notes that
 * differ one after the other (joinNotes), a folder from the newest record that
 * has one, the earliest date any of them holds, starred if any of them is, and
 * visited if any of them is: a place you have been to stays visited whichever
 * record is newer. When the result differs from the newest record in any field,
 * the status included, it is stamped 1 ms past it, so it wins over every
 * device's copy of the records it joins, the newest's included, while a later
 * edit still wins over it. The stamp, like the rest of the result, depends on
 * the records alone, so two devices joining the same records write the same
 * result and converge. Returns the others too, newest first: the records the
 * join replaces.
 */
export function joinPlace(records: [Visit, ...Visit[]]): { joined: Visit; others: Visit[] } {
  const group = [...records].sort(
    (a, b) => stampOf(b).localeCompare(stampOf(a)) || a.visitId.localeCompare(b.visitId),
  ) as [Visit, ...Visit[]];
  const [kept, ...others] = group;
  if (!others.length) return { joined: kept, others };
  const photos = [...(kept.photos ?? [])];
  const srcs = new Set(photos.map((p) => p.src));
  for (const v of others) {
    for (const p of v.photos ?? []) {
      if (photos.length >= MAX_PHOTOS_PER_VISIT) break; // the gallery is full: drop the rest
      if (!srcs.has(p.src)) {
        srcs.add(p.src);
        photos.push(p);
      }
    }
  }
  const joined: Visit = {
    ...kept,
    status: group.some((v) => v.status === "visited") ? "visited" : kept.status,
    favorite: others.some((v) => v.favorite) || kept.favorite,
    // The earliest date any of them holds, since a date says when you first
    // went; dates are YYYY-MM-DD, so they sort as text.
    date: group.map((v) => v.date).filter((d): d is string => !!d).sort()[0] ?? kept.date,
    note: joinNotes(group.map((v) => v.note)) ?? kept.note,
    folder: group.map((v) => v.folder).find((f) => f != null) ?? kept.folder,
    photos: photos.length ? photos : kept.photos,
  };
  if (canonicalJson(joined) === canonicalJson(kept)) return { joined: kept, others };
  return { joined: { ...joined, updatedAt: new Date(Date.parse(stampOf(kept)) + 1).toISOString() }, others };
}

/**
 * Migrate a visit's legacy single `photo` into the `photos` gallery and drop the
 * legacy field, so the rest of the app only ever reads `photos`. Idempotent —
 * safe to run on every load/import. Returns a new object (never mutates input).
 */
export function normalizeVisitPhotos(v: Visit): Visit {
  const photos: Photo[] = v.photos ? [...v.photos] : [];
  if (v.photo && !photos.some((p) => p.src === v.photo)) {
    photos.unshift({ src: v.photo, caption: null });
  }
  const { photo: _legacy, ...rest } = v;
  // Only carry `photos` when there is at least one — keeps photo-less records and
  // exports clean, and the rest of the app reads `v.photos ?? []`.
  return photos.length ? { ...rest, photos } : rest;
}

/**
 * Backfill `updatedAt` from `addedAt` for records made before the field existed
 * (spec 013 migration). Idempotent and non-mutating — a record that already has
 * `updatedAt` is returned untouched. Run on load and on any bulk set, so the
 * newest-wins merge always has a timestamp to compare while `addedAt` stays put.
 */
export function backfillUpdatedAt<T extends { addedAt: string; updatedAt?: string }>(r: T): T {
  return r.updatedAt ? r : { ...r, updatedAt: r.addedAt };
}

/** Current instant as an ISO-8601 string — the `updatedAt`/tombstone timestamp every
 *  store stamps on a write (one definition instead of a copy per store). */
export const stampNow = (): string => new Date().toISOString();

/** Days in a month (1–12) of a proleptic Gregorian year. Pure arithmetic, so it
 *  never depends on the device's time zone. */
export function daysInMonth(year: number, month: number): number {
  const leap = (year % 4 === 0 && year % 100 !== 0) || year % 400 === 0;
  return [31, leap ? 29 : 28, 31, 30, 31, 30, 31, 31, 30, 31, 30, 31][month - 1] ?? 0;
}

/** Whether a `YYYY`, `YYYY-MM` or `YYYY-MM-DD` string names a real year, month or
 *  day: no month 13, no Feb 30. Anything else is false. */
export function isCalendarDate(s: string): boolean {
  const m = /^(\d{4})(?:-(\d{2})(?:-(\d{2}))?)?$/.exec(s);
  if (!m) return false;
  if (m[2] == null) return true;
  const month = Number(m[2]);
  if (month < 1 || month > 12) return false;
  if (m[3] == null) return true;
  const day = Number(m[3]);
  return day >= 1 && day <= daysInMonth(Number(m[1]), month);
}

/** Whether `s` is a full `YYYY-MM-DD` day that exists: what a visit's or a story's
 *  date must be in the file. `isCalendarDate` also takes a year or a month, as a
 *  trip's date may be. */
export function isCalendarDay(s: string): boolean {
  return /^\d{4}-\d{2}-\d{2}$/.test(s) && isCalendarDate(s);
}

/** A visit or trip date that has the right shape but names no real day
 *  (2024-13-45, 2024-02-30) is no date: null. Shape is the caller's to check. */
export const calendarDateOrNull = (v: string | null | undefined): string | null =>
  v != null && isCalendarDate(v) ? v : null;

/** `calendarDateOrNull` for a field that takes only a full day, a visit's. */
export const calendarDayOrNull = (v: string | null | undefined): string | null =>
  v != null && isCalendarDay(v) ? v : null;

/** The date an edit stores: null when `next` is empty (the date is cleared), `next`
 *  when `valid` accepts it, else the `prior` stored date, so a refused edit changes
 *  nothing. */
export function editedDate(
  next: string | null,
  prior: string | null | undefined,
  valid: (s: string) => boolean,
): string | null {
  if (!next) return null;
  return valid(next) ? next : (prior ?? null);
}

/** The stamp of a record's deletion: now, or just after the record's own stamp
 *  when that is later (a device whose clock runs fast wrote it), so the tombstone
 *  always sorts after the version it deletes and the merge keeps it deleted. */
export function stampDeletion(r: { updatedAt?: string; addedAt: string } | undefined): string {
  const own = r ? Date.parse(r.updatedAt ?? r.addedAt) + 1 : NaN;
  return new Date(own > Date.now() ? own : Date.now()).toISOString();
}

/** Tombstones older than this many days may be retired at a sync (FR-011). */
export const DEFAULT_GC_HORIZON_DAYS = 90;

/**
 * The stamp of the tombstone of a record a join replaced (joinPlace): the
 * record's own, so its copies are deleted wherever they are held, while an edit
 * made to it since on a device yet to sync wins and is joined in its turn. An own
 * stamp older than half the horizon is raised to that, since the sync would
 * retire it before other devices see it: every one has at least half the horizon
 * to sync in, and an edit older than that is lost. Compared as text, as the merge
 * compares stamps.
 */
export function stampReplaced(
  r: { updatedAt?: string; addedAt: string },
  now = new Date(),
  horizonDays = DEFAULT_GC_HORIZON_DAYS,
): string {
  const own = r.updatedAt ?? r.addedAt;
  const floor = new Date(now.getTime() - (horizonDays / 2) * 24 * 60 * 60 * 1000).toISOString();
  return own > floor ? own : floor;
}
