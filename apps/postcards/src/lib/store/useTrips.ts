import { create } from "zustand";
import {
  backfillUpdatedAt,
  calendarDateOrNull,
  editedDate,
  isCalendarDate,
  placeKey,
  stampDeletion,
  stampNow,
} from "../schema/helpers";
import type { PlaceRef, TravelMode, Trip } from "../schema/models";
import * as db from "../db/tripsDb";
import * as visitsDb from "../db/visitsDb";
import { uuid } from "./uuid";
import { revertRecords, writeOrRevert, type RecordChange } from "./writeOrRevert";

/** The first non-empty entry of `dates` (a day, month or year): the date the trip
 *  composer gives a trip whose stops are dated. */
const firstDate = (dates: (string | null)[] | undefined): string | null => dates?.find((d) => d) ?? null;

/** Whether two stop lists name the same places in the same order. */
const sameStops = (a: PlaceRef[], b: PlaceRef[]): boolean =>
  a.length === b.length && a.every((p, i) => placeKey(p) === placeKey(b[i]!));

/** Now, as the ISO stamp written to `updatedAt` on every mutating path (spec 013). */

interface TripsState {
  trips: Trip[];
  loaded: boolean;
  load: () => Promise<void>;
  // Each write below resolves to false, an add to null, when the device refused
  // it: writeOrRevert has then put the list back and shown why. A call with
  // nothing to write resolves to true.
  addTrip: (input: {
    from: PlaceRef;
    to: PlaceRef;
    /** Ordered stops for a multi-stop journey (spec 019); ≥2 or omitted. */
    stops?: PlaceRef[];
    mode?: TravelMode;
    /** Per-leg transport (spec 019); omitted when every leg uses `mode`. */
    legModes?: TravelMode[];
    /** Per-stop dates (spec 021), aligned to `stops`; omitted when none are set. */
    stopDates?: (string | null)[];
    date?: string | null;
    carrier?: string | null;
    note?: string | null;
    /** Optional folder label (e.g. "Japan 2024"); omitted when empty. */
    name?: string | null;
  }) => Promise<Trip | null>;
  updateTrip: (
    tripId: string,
    changes: Partial<
      Pick<
        Trip,
        "from" | "to" | "stops" | "mode" | "legModes" | "stopDates" | "date" | "carrier" | "note" | "name"
      >
    >,
  ) => Promise<boolean>;
  removeTrip: (tripId: string) => Promise<boolean>;
  /** Put ONE trip back (the undo of a delete or an edit): upsert by tripId. */
  restoreTrip: (trip: Trip) => Promise<boolean>;
}

export const useTrips = create<TripsState>((set, get) => ({
  trips: [],
  loaded: false,
  async load() {
    // Backfill `updatedAt` from `addedAt` for trips made before sync existed.
    const trips = (await visitsDb.loadOrEmpty(db.getAllTrips)).map(backfillUpdatedAt);
    set({ trips, loaded: true });
  },
  async addTrip({
    from,
    to,
    stops,
    mode = "flight",
    legModes,
    stopDates,
    date = null,
    carrier = null,
    note = null,
    name = null,
  }) {
    // A date of a shape the file schema refuses (a five-digit year) would fail every
    // export; one naming no real day loads as undated. Either reads as none here.
    stopDates = stopDates?.map(calendarDateOrNull);
    // TripComposer dates a trip by its first dated stop, so a non-empty refused date
    // falls back to the first stop date that survived rather than leaving it undated.
    date = calendarDateOrNull(date) ?? (date ? firstDate(stopDates) : null);
    const at = new Date().toISOString();
    const trip: Trip = {
      tripId: uuid(),
      from,
      to,
      // Only carry `stops` for a real multi-stop journey (≥2); a single-leg trip
      // stays lean and never gains the key (mirrors the schema's optional field).
      ...(stops && stops.length >= 2 ? { stops } : {}),
      mode,
      // Only carry per-leg modes when a leg actually differs from `mode` (a
      // uniform trip stays lean and byte-identical to a pre-legModes file).
      ...(legModes && legModes.length ? { legModes } : {}),
      // Only carry per-stop dates when at least one is set — an all-null/absent
      // array never persists (stays byte-identical to a pre-stopDates file).
      ...(stopDates && stopDates.some((d) => d) ? { stopDates } : {}),
      date,
      carrier,
      note,
      // Only carry `name` when set — keep photo-less/label-less trips clean and
      // never store an empty/undefined key (mirrors the schema's optional field).
      ...(name && name.trim() ? { name: name.trim() } : {}),
      addedAt: at,
      updatedAt: at,
    };
    set({ trips: [...get().trips, trip] });
    const saved = await writeOrRevertTrips(() => db.putTrip(trip), [{ after: trip }]);
    return saved ? trip : null;
  },
  async updateTrip(tripId, changes) {
    const existing = get().trips.find((t) => t.tripId === tripId);
    if (!existing) return true;
    // A date the backup file's schema would refuse keeps the stored one (a trip may
    // be dated by year or month too, hence `isCalendarDate`); an empty one still
    // clears. Stop dates first, since the trip's date can fall back to them below.
    if (changes.stopDates) {
      // A stop's stored date is kept by position, so only while the stop list is
      // unchanged: after a change, position i is another stop and the entry is none.
      // A trip with no `stops` key is the two-stop list [from, to].
      const unmoved =
        !changes.stops || sameStops(changes.stops, existing.stops ?? [existing.from, existing.to]);
      const priorDates = unmoved ? existing.stopDates : undefined;
      changes = {
        ...changes,
        stopDates: changes.stopDates.map((d, i) => editedDate(d, priorDates?.[i], isCalendarDate)),
      };
    }
    if (changes.date !== undefined) {
      // As in addTrip: where stop dates are sent too, a refused date becomes the
      // first stop date that survived. With none left, the trip is undated, unless
      // it had no stop dates before: its own date is then its only one, and stays.
      // Without stop dates, a refused date keeps the stored one.
      const refused = !!changes.date && !isCalendarDate(changes.date);
      const date =
        refused && changes.stopDates
          ? (firstDate(changes.stopDates) ?? (existing.stopDates?.some((d) => d) ? null : existing.date))
          : editedDate(changes.date, existing.date, isCalendarDate);
      changes = { ...changes, date };
    }
    const updated: Trip = { ...existing, ...changes, updatedAt: stampNow() };
    // Normalize an edited folder label: trim it, and drop the key entirely when
    // cleared so we never persist an empty `name` (the schema forbids it).
    if ("name" in changes) {
      const nm = changes.name?.trim();
      if (nm) updated.name = nm;
      else delete updated.name;
    }
    // Drop `legModes` when it's cleared (a uniform-mode edit), so the trip never
    // keeps a stale per-leg array and stays lean.
    if ("legModes" in changes && !changes.legModes?.length) delete updated.legModes;
    // Drop `stopDates` when no date remains, so clearing every per-stop date leaves
    // the trip byte-identical to one that never had them.
    if ("stopDates" in changes && !changes.stopDates?.some((d) => d)) delete updated.stopDates;
    set({ trips: get().trips.map((t) => (t.tripId === tripId ? updated : t)) });
    return writeOrRevertTrips(() => db.putTrip(updated), [{ before: existing, after: updated }]);
  },
  async removeTrip(tripId) {
    const gone = get().trips.find((t) => t.tripId === tripId);
    set({ trips: get().trips.filter((t) => t.tripId !== tripId) });
    const deleted = await writeOrRevertTrips(() => db.deleteTrip(tripId), [{ before: gone }]);
    if (!deleted) return false;
    // Tombstone the deletion so it propagates on sync (spec 013, FR-009). The
    // trip is off the disk by now, so the removal holds until the next sync,
    // which finds no tombstone and takes the trip back from the synced copy,
    // which still holds it. A refused tombstone shows no toast, which would replace the
    // screen's Removed toast and its Undo.
    await visitsDb.putTombstone("trip", tripId, stampDeletion(gone)).catch(() => {});
    return true;
  },
  async restoreTrip(trip) {
    // Bump `updatedAt` so the restored trip wins on the next merge, over its own
    // tombstone or over the undone edit a sync already pushed, and clear that
    // tombstone so the restore is clean (mirrors useVisits.restoreVisit).
    const restored: Trip = { ...trip, updatedAt: stampNow() };
    const previous = get().trips.find((t) => t.tripId === restored.tripId);
    set({
      trips: previous
        ? get().trips.map((t) => (t.tripId === restored.tripId ? restored : t))
        : [...get().trips, restored],
    });
    const put = await writeOrRevertTrips(
      () => db.putTrip(restored),
      [{ before: previous, after: restored }],
    );
    if (!put) return false;
    // The trip is on the disk by now, newer than its tombstone, so a failed
    // tombstone delete puts nothing back; the toast still shows.
    return writeOrRevert(
      () => visitsDb.deleteTombstone("trip", restored.tripId),
      () => {},
    );
  },
}));

/** Run a trips write; if it fails, put back the trips `changes` names as they
 *  were before the change (see writeOrRevert). */
function writeOrRevertTrips(
  write: () => Promise<unknown>,
  changes: RecordChange<Trip>[],
): Promise<boolean> {
  return writeOrRevert(write, () =>
    useTrips.setState({
      trips: revertRecords(useTrips.getState().trips, (t) => t.tripId, changes),
    }),
  );
}
