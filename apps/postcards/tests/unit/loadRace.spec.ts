import { describe, it, expect, vi, beforeEach } from "vitest";
vi.mock("idb", () => import("./fakeIdb"));
import { clearDatabases } from "./fakeIdb";
import * as db from "../../src/lib/db/visitsDb";
import { useVisits } from "../../src/lib/store/useVisits";
import type { Visit } from "../../src/lib/schema/models";

// The startup read joins the records of one place an earlier build could store
// twice, writes the join back, and only then shows the list (`loaded`): no
// screen writes a visit before that (loadGate.spec.tsx), so nothing changes
// under the read or its write.

(globalThis as { indexedDB?: unknown }).indexedDB = {};
const paris = { kind: "city" as const, id: "2988507", name: "Paris", countryId: "FR" };
const rome = { kind: "city" as const, id: "3169070", name: "Rome", countryId: "IT" };
const stored = (place: typeof paris, over: Partial<Visit> = {}): Visit => ({
  visitId: `stored-${place.id}`,
  place,
  status: "visited",
  favorite: false,
  date: "2020-01-01",
  note: "honeymoon",
  folder: "Trips",
  addedAt: "2020-01-01T00:00:00.000Z",
  updatedAt: "2020-01-01T00:00:00.000Z",
  ...over,
});
// What a place holds, whichever record's id the join kept (the newest's).
const pick = ({ place, status, favorite, date, note, folder }: Visit) => ({
  place: place.id,
  status,
  favorite,
  date,
  note,
  folder,
});
const byPlace = (list: Visit[]) => list.map(pick).sort((a, b) => a.place.localeCompare(b.place));

describe("the startup read", () => {
  beforeEach(() => {
    clearDatabases();
    useVisits.setState({ visits: [], loaded: false });
  });

  it("is shared by a second load() made while it runs", async () => {
    await db.putVisit(stored(paris));
    const reads = vi.spyOn(db, "getAllVisits");
    const first = useVisits.getState().load(); // app start
    const second = useVisits.getState().load(); // "Sync now" before the read lands
    await Promise.all([first, second]);
    expect(reads).toHaveBeenCalledTimes(1);
    reads.mockRestore();
    expect(byPlace(useVisits.getState().visits)).toEqual([pick(stored(paris))]);
  });
});

describe("two records of one place already on disk", () => {
  // The pair an earlier build's startup race could store: the visited record
  // with a note and a photo, then a bare want-list mark under a new id.
  const PNG =
    "data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAAC0lEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==";
  const visited = stored(paris, { photos: [{ src: PNG, caption: "dusk" }] });
  const mark = stored(paris, {
    visitId: "zz-mark",
    status: "wishlist",
    date: null,
    note: null,
    folder: undefined,
    addedAt: "2026-01-01T00:00:00.000Z",
    updatedAt: "2026-01-01T00:00:00.000Z",
  });
  const reload = async () => {
    useVisits.setState({ visits: [], loaded: false });
    await useVisits.getState().load();
  };

  beforeEach(async () => {
    clearDatabases();
    await db.putVisits([visited, mark]);
  });

  it("load as one visited record with the note and photo, on disk too", async () => {
    await reload();
    const joined = [pick(visited)];
    expect(byPlace(useVisits.getState().visits)).toEqual(joined);
    // Under the newest record's id, the mark's, with the visited record's photo.
    expect(useVisits.getState().visits.map((v) => [v.visitId, v.photos?.map((p) => p.src)])).toEqual([
      ["zz-mark", [PNG]],
    ]);
    await reload();
    expect(byPlace(useVisits.getState().visits)).toEqual(joined);
    expect(useVisits.getState().visits[0]!.photos?.map((p) => p.src)).toEqual([PNG]);
  });

  it("are shown only once the joined record is on disk", async () => {
    // A slow write stands in for the transaction's duration; the list must not
    // show, and so take a tap, before it has landed.
    const write = db.replaceJoinedVisits;
    let written = false;
    const slowWrite = vi.spyOn(db, "replaceJoinedVisits").mockImplementation(async (joined, replaced) => {
      await new Promise((r) => setTimeout(r, 50));
      await write(joined, replaced);
      written = true;
    });
    // Whether the write had landed at the moment `loaded` first turned true.
    let writeLandedWhenShown: boolean | undefined;
    const unsubscribe = useVisits.subscribe((s) => {
      if (s.loaded && writeLandedWhenShown === undefined) writeLandedWhenShown = written;
    });
    await reload();
    unsubscribe();
    slowWrite.mockRestore();
    expect(writeLandedWhenShown).toBe(true);
  });

  it("tombstone the record the join replaced, within the sync's horizon but not as of now", async () => {
    const daysAgo = (n: number) => new Date(Date.now() - n * 86_400_000).toISOString();
    await reload();
    const tombstones = await db.getAllTombstones();
    expect(tombstones.map(({ key, id }) => [key, id])).toEqual([[`visit:${visited.visitId}`, visited.visitId]]);
    // Later than the record's own 2020 stamp, which the sync's 90-day horizon would
    // retire, and earlier than an edit another device made in the last weeks.
    expect(tombstones[0]!.deletedAt > daysAgo(46) && tombstones[0]!.deletedAt < daysAgo(44)).toBe(true);
  });

  it("are unmarked by one tap, and stay so after a reload", async () => {
    await reload();
    await useVisits.getState().toggleVisit(paris);
    expect(useVisits.getState().visits).toEqual([]);
    await reload();
    expect(useVisits.getState().visits).toEqual([]);
  });
});

describe("the star on a place with no record", () => {
  it("adds it to the want-list, starred", async () => {
    clearDatabases();
    useVisits.setState({ visits: [], loaded: true });
    await useVisits.getState().toggleFavorite(rome);
    expect(useVisits.getState().visits).toEqual([
      expect.objectContaining({ status: "wishlist", favorite: true }),
    ]);
  });
});
