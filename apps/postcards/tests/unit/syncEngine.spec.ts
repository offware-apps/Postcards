import { describe, it, expect, vi } from "vitest";
vi.mock("idb", () => import("./fakeIdb"));
import { clearDatabases } from "./fakeIdb";
import * as db from "../../src/lib/db/visitsDb";
import { useVisits } from "../../src/lib/store/useVisits";
import { importFile } from "../../src/features/backup/importJson";
import { serializeFile } from "../../src/features/backup/exportJson";
import { backfillUpdatedAt, joinPlace } from "../../src/lib/schema/helpers";
import type { SyncTombstone, Visit } from "../../src/lib/schema/models";
import {
  syncOnce,
  emptySnapshots,
  SyncConflictError,
  SyncGuardError,
  type StoreSnapshots,
  type SyncRemote,
} from "../../src/lib/sync/engine";

// End-to-end device-sync tests through the REAL portable-file codec (export +
// validated/sanitized import), against an in-memory git remote. This exercises the
// pull → merge → push cycle, tombstones and the push-race retry — no network.

// The store's startup read, used by one describe below, runs on the faked `idb`
// only where an IndexedDB global exists (hasIndexedDB), as in the store specs.
(globalThis as { indexedDB?: unknown }).indexedDB = {};

/** A minimal git remote in memory: `version` is the opaque token, bumped per push;
 *  a push whose expectedVersion is stale throws, exactly like a non-fast-forward. */
class MemoryRemote implements SyncRemote {
  readonly name = "memory";
  content: string | null = null;
  version = 0;
  pushes = 0;

  private token(): string | null {
    return this.content == null ? null : String(this.version);
  }

  async pull() {
    return { content: this.content, version: this.token() };
  }

  async push(content: string, _message: string, expectedVersion: string | null): Promise<void> {
    if (this.token() !== expectedVersion) throw new SyncConflictError();
    this.content = content;
    this.version += 1;
    this.pushes += 1;
  }
}

const part = (tombs: SyncTombstone[], kind: SyncTombstone["kind"]) =>
  tombs.filter((t) => t.kind === kind).map(({ id, deletedAt }) => ({ id, deletedAt }));

function parse(text: string): StoreSnapshots {
  const r = importFile(text);
  if (!r.ok) throw new Error(r.error);
  return {
    visits: { records: r.visits.map(backfillUpdatedAt), tombstones: part(r.tombstones, "visit") },
    trips: { records: r.trips.map(backfillUpdatedAt), tombstones: part(r.tombstones, "trip") },
    stories: { records: r.stories.map(backfillUpdatedAt), tombstones: part(r.tombstones, "story") },
  };
}

function serialize(m: StoreSnapshots): string {
  const tombs: SyncTombstone[] = [
    ...m.visits.tombstones.map((t) => ({ kind: "visit" as const, id: t.id, deletedAt: t.deletedAt })),
    ...m.trips.tombstones.map((t) => ({ kind: "trip" as const, id: t.id, deletedAt: t.deletedAt })),
    ...m.stories.tombstones.map((t) => ({ kind: "story" as const, id: t.id, deletedAt: t.deletedAt })),
  ];
  return serializeFile(m.visits.records, m.trips.records, m.stories.records, new Date(), tombs);
}

// A fixed "now" AFTER every fixture timestamp, so the 90-day tombstone-retirement
// horizon is deterministic (independent of the wall clock the tests run on).
const NOW = "2026-03-15T00:00:00.000Z";

/** Run one sync for a device holding `local`, capturing what it persists. */
async function sync(local: StoreSnapshots, remote: MemoryRemote) {
  let persisted: StoreSnapshots = emptySnapshots();
  const result = await syncOnce({
    localSnapshots: local,
    remote,
    parse,
    serialize,
    persist: async (m) => {
      persisted = m;
    },
    now: () => new Date(NOW),
  });
  return { result, persisted };
}

/** A distinct visit — distinct place so the import's one-per-place rule never merges two. */
function visit(id: string, updatedAt: string, note: string | null = null): Visit {
  return {
    visitId: id,
    place: { kind: "city", id: `${id}-place`, name: `Place ${id}`, countryId: "FR" },
    status: "visited",
    favorite: false,
    date: null,
    note,
    addedAt: "2026-01-01T00:00:00.000Z",
    updatedAt,
  };
}

const visits = (...v: Visit[]): StoreSnapshots => ({
  visits: { records: v, tombstones: [] },
  trips: { records: [], tombstones: [] },
  stories: { records: [], tombstones: [] },
});

/** Order-independent identity of a converged state (sorted records + tombstones). */
function canonical(s: StoreSnapshots): string {
  const ids = s.visits.records.map((v) => v.visitId).sort();
  return JSON.stringify({
    visitIds: ids,
    records: [...s.visits.records].sort((a, b) => a.visitId.localeCompare(b.visitId)),
    tombstones: [...s.visits.tombstones].sort((a, b) => a.id.localeCompare(b.id)),
  });
}

describe("syncOnce (git-mode device sync)", () => {
  it("two devices' divergent edits converge after a round-trip (SC-001/SC-002)", async () => {
    const remote = new MemoryRemote();
    const a1 = await sync(visits(visit("a", "2026-02-01T00:00:00.000Z")), remote); // seeds remote
    expect(a1.result.createdRemote).toBe(true);

    const b1 = await sync(visits(visit("b", "2026-02-02T00:00:00.000Z")), remote);
    // B pulled A's record and added its own.
    expect(b1.persisted.visits.records.map((v) => v.visitId).sort()).toEqual(["a", "b"]);

    // A re-syncs (still only knows "a") and now sees "b" too.
    const a2 = await sync(visits(visit("a", "2026-02-01T00:00:00.000Z")), remote);
    expect(a2.persisted.visits.records.map((v) => v.visitId).sort()).toEqual(["a", "b"]);

    // Both devices reached the identical converged state.
    expect(canonical(a2.persisted)).toBe(canonical(b1.persisted));
  });

  it("keeps the newer edit when the same record changed on both devices (FR-005)", async () => {
    const remote = new MemoryRemote();
    await sync(visits(visit("c", "2026-01-01T00:00:00.000Z", "orig")), remote); // seed

    // A edits at T1, B edits the same record at the later T2.
    await sync(visits(visit("c", "2026-02-01T00:00:00.000Z", "from A")), remote);
    const b = await sync(visits(visit("c", "2026-03-01T00:00:00.000Z", "from B")), remote);
    // Re-sync A: it must converge to the newest (B's) version.
    const a = await sync(visits(visit("c", "2026-02-01T00:00:00.000Z", "from A")), remote);

    expect(a.persisted.visits.records[0]!.note).toBe("from B");
    expect(b.persisted.visits.records[0]!.note).toBe("from B");
  });

  it("a deletion propagates and stays deleted across further syncs (SC-004)", async () => {
    const remote = new MemoryRemote();
    await sync(visits(visit("x", "2026-01-01T00:00:00.000Z")), remote); // seed the record
    const b = await sync(visits(visit("x", "2026-01-01T00:00:00.000Z")), remote); // B has it
    expect(b.persisted.visits.records.map((v) => v.visitId)).toEqual(["x"]);

    // A deletes it (record gone + tombstone), then syncs.
    const aDeleted: StoreSnapshots = {
      visits: { records: [], tombstones: [{ id: "x", deletedAt: "2026-02-01T00:00:00.000Z" }] },
      trips: { records: [], tombstones: [] },
      stories: { records: [], tombstones: [] },
    };
    await sync(aDeleted, remote);

    // B (still holding the record) syncs → the record is removed.
    const b2 = await sync(visits(visit("x", "2026-01-01T00:00:00.000Z")), remote);
    expect(b2.persisted.visits.records).toEqual([]);
    expect(b2.result.visits.removed).toBe(1);

    // And it does not come back on a second round.
    const b3 = await sync(b2.persisted, remote);
    expect(b3.persisted.visits.records).toEqual([]);
  });

  it("re-syncing already-converged data is a no-op (SC-005): 0 changes, no push", async () => {
    const remote = new MemoryRemote();
    const seeded = await sync(visits(visit("n", "2026-01-01T00:00:00.000Z")), remote);
    const pushesAfterSeed = remote.pushes;

    const again = await sync(seeded.persisted, remote);
    expect(again.result.total).toEqual({ added: 0, updated: 0, removed: 0 });
    expect(remote.pushes).toBe(pushesAfterSeed); // nothing to push
  });

  it("recovers from a push race by re-pulling and re-merging (FR-012)", async () => {
    // A remote that lets a competitor land once, mid-push, forcing a non-fast-forward.
    class RacingRemote extends MemoryRemote {
      raceContent: string | null = null;
      private raced = false;
      override async push(content: string, message: string, expected: string | null): Promise<void> {
        if (!this.raced && this.raceContent != null) {
          this.raced = true;
          // The competitor's write lands first...
          this.content = this.raceContent;
          this.version += 1;
          throw new SyncConflictError();
        }
        return super.push(content, message, expected);
      }
    }
    const remote = new RacingRemote();
    await sync(visits(visit("seed", "2026-01-01T00:00:00.000Z")), remote); // seed
    // Competitor has added record "comp"; it will land during our push.
    remote.raceContent = serialize(
      visits(visit("seed", "2026-01-01T00:00:00.000Z"), visit("comp", "2026-01-05T00:00:00.000Z")),
    );

    const mine = await sync(visits(visit("mine", "2026-01-06T00:00:00.000Z")), remote);
    // After the retry, our merge includes the seed, the competitor's and our own record.
    expect(mine.persisted.visits.records.map((v) => v.visitId).sort()).toEqual([
      "comp",
      "mine",
      "seed",
    ]);
  });

  it("rejects a malformed pulled file without touching local (SC-007)", async () => {
    const remote = new MemoryRemote();
    // Seed the remote with hostile, non-Postcards content.
    remote.content = "{ not json";
    remote.version = 1;
    await expect(sync(visits(visit("safe", "2026-01-01T00:00:00.000Z")), remote)).rejects.toThrow();
    // The remote was never overwritten (local push never happened).
    expect(remote.content).toBe("{ not json");
  });
});

describe("syncOnce safety guard (mass-deletion remediation)", () => {
  const T = "2026-02-01T00:00:00.000Z"; // record edit time
  const DEL = "2026-02-10T00:00:00.000Z"; // deletion time (after the edit, before NOW)

  /** A remote whose file was RESET to nothing but a tombstone for each id — the
   *  "remote was emptied/reset" scenario that would silently wipe local data. */
  function resetRemoteTombstoning(ids: string[]): MemoryRemote {
    const remote = new MemoryRemote();
    const reset: StoreSnapshots = {
      visits: { records: [], tombstones: ids.map((id) => ({ id, deletedAt: DEL })) },
      trips: { records: [], tombstones: [] },
      stories: { records: [], tombstones: [] },
    };
    remote.content = serialize(reset);
    remote.version = 1;
    return remote;
  }

  // Gate a pull that would remove more than half of local records.
  const gateHalf = (info: { local: number; removed: number }) =>
    info.removed > 0 && info.removed > info.local / 2;

  it("blocks a pull that would wipe a large share of local records (nothing written or pushed)", async () => {
    const remote = resetRemoteTombstoning(["v1", "v2", "v3", "v4"]);
    const local = visits(visit("v1", T), visit("v2", T), visit("v3", T), visit("v4", T));
    let persisted: StoreSnapshots | null = null;
    await expect(
      syncOnce({
        localSnapshots: local,
        remote,
        parse,
        serialize,
        persist: async (m) => {
          persisted = m;
        },
        now: () => new Date(NOW),
        guard: gateHalf,
      }),
    ).rejects.toBeInstanceOf(SyncGuardError);
    expect(persisted).toBeNull(); // local never touched
    expect(remote.pushes).toBe(0); // remote never overwritten
  });

  it("the guard error carries the exact counts it prevented", async () => {
    const remote = resetRemoteTombstoning(["v1", "v2", "v3", "v4"]);
    const local = visits(visit("v1", T), visit("v2", T), visit("v3", T), visit("v4", T));
    try {
      await syncOnce({
        localSnapshots: local,
        remote,
        parse,
        serialize,
        persist: async () => {},
        now: () => new Date(NOW),
        guard: gateHalf,
      });
      throw new Error("expected SyncGuardError");
    } catch (e) {
      expect(e).toBeInstanceOf(SyncGuardError);
      expect((e as SyncGuardError).localCount).toBe(4);
      expect((e as SyncGuardError).removedCount).toBe(4);
    }
  });

  it("force bypasses the guard and applies the deletion deliberately", async () => {
    const remote = resetRemoteTombstoning(["v1", "v2", "v3", "v4"]);
    const local = visits(visit("v1", T), visit("v2", T), visit("v3", T), visit("v4", T));
    let persisted: StoreSnapshots = emptySnapshots();
    const result = await syncOnce({
      localSnapshots: local,
      remote,
      parse,
      serialize,
      persist: async (m) => {
        persisted = m;
      },
      now: () => new Date(NOW),
      guard: gateHalf,
      force: true,
    });
    expect(persisted.visits.records).toEqual([]);
    expect(result.visits.removed).toBe(4);
  });

  it("does not gate a normal converging sync that removes nothing", async () => {
    const remote = new MemoryRemote();
    await sync(visits(visit("a", T)), remote); // seed (no guard)
    let persisted: StoreSnapshots = emptySnapshots();
    const result = await syncOnce({
      localSnapshots: visits(visit("b", "2026-02-05T00:00:00.000Z")),
      remote,
      parse,
      serialize,
      persist: async (m) => {
        persisted = m;
      },
      now: () => new Date(NOW),
      guard: gateHalf, // present, but no removal occurs → not triggered
    });
    expect(persisted.visits.records.map((v) => v.visitId).sort()).toEqual(["a", "b"]);
    expect(result.visits.removed).toBe(0);
  });
});

describe("the same place marked on two devices", () => {
  const PNG =
    "data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAAC0lEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==";
  const PNG2 = PNG.replace("ggg==", "ggA=="); // a second image that still decodes
  const paris = (id: string, updatedAt: string, src: string, note: string | null): Visit => ({
    ...visit(id, updatedAt, note),
    place: { kind: "city", id: "2988507", name: "Paris", countryId: "FR" },
    photos: [{ src, caption: id }],
  });

  it("collapses into one record, the newest, with both galleries, on both devices", async () => {
    const remote = new MemoryRemote();
    const b = await sync(visits(paris("b", "2026-02-01T00:00:00.000Z", PNG, "from B")), remote);
    const a = await sync(visits(paris("a", "2026-02-02T00:00:00.000Z", PNG2, "from A")), remote);
    expect(a.persisted.visits.records).toHaveLength(1);
    const kept = a.persisted.visits.records[0]!;
    expect(kept.visitId).toBe("a");
    expect(kept.note).toBe("from A\n\nfrom B");
    expect(kept.photos!.map((p) => p.caption)).toEqual(["a", "b"]);
    expect(a.persisted.visits.tombstones.map((t) => t.id)).toEqual(["b"]);

    // B syncs again with what it holds and reaches the same state.
    const b2 = await sync(b.persisted, remote);
    expect(b2.persisted.visits).toEqual(a.persisted.visits);
  });

  it("keeps the older record's note, date, folder and photo through every later sync", async () => {
    const remote = new MemoryRemote();
    // The phone visited Paris with a note, a folder and a photo; the laptop
    // marked it later, bare, and syncs first. Were the joined record left at the
    // laptop record's stamp, the laptop's own bare copy would tie with it and
    // win, its JSON sorting last, taking the note, folder and photo away again.
    const phone: Visit = {
      ...paris("phone", "2026-01-01T00:00:00.000Z", PNG, "the Louvre at dusk"),
      date: "2025-05-01",
      folder: "France 2025",
    };
    const laptop: Visit = { ...visit("laptop", "2026-02-01T00:00:00.000Z"), place: phone.place, date: "2026-02-01" };
    const parisOf = (s: StoreSnapshots) => {
      expect(s.visits.records).toHaveLength(1);
      const { visitId, note, date, folder, photos } = s.visits.records[0]!;
      return { visitId, note, date, folder, photos: photos?.map((p) => p.caption) };
    };
    const joined = {
      visitId: "laptop",
      note: "the Louvre at dusk",
      date: "2025-05-01", // both have one: the earliest, when Paris was first visited
      folder: "France 2025",
      photos: ["phone"],
    };

    const laptop1 = await sync(visits(laptop), remote);
    const phone1 = await sync(visits(phone), remote);
    expect(parisOf(phone1.persisted)).toEqual(joined);
    const laptop2 = await sync(laptop1.persisted, remote);
    expect(parisOf(laptop2.persisted)).toEqual(joined);
    const phone2 = await sync(phone1.persisted, remote);
    expect(parisOf(phone2.persisted)).toEqual(joined);
    expect(parisOf(parse(remote.content!))).toEqual(joined);
    expect(phone2.persisted.visits).toEqual(laptop2.persisted.visits);
  });

  it("stamps a record that gains a favourite 1 ms past the newest, and leaves one that gains nothing as it is", async () => {
    const remote = new MemoryRemote();
    const older = { ...paris("older", "2026-02-01T00:00:00.000Z", PNG, "a note"), favorite: true };
    const newer = { ...paris("newer", "2026-02-02T00:00:00.000Z", PNG, "a note"), favorite: true };
    await sync(visits(older), remote);
    const same = await sync(visits(newer), remote);
    expect(same.persisted.visits.records).toEqual([newer]);

    const bare = { ...visit("bare", "2026-02-03T00:00:00.000Z"), place: older.place };
    const joined = await sync(visits(bare), remote);
    expect(joined.persisted.visits.records.map((v) => [v.visitId, v.updatedAt, v.favorite])).toEqual([
      ["bare", "2026-02-03T00:00:00.001Z", true],
    ]);
  });

  // The phone's record is replaced by the laptop's in the laptop's sync, while
  // the phone holds an edit of it that it has yet to sync.
  it.each([
    ["days ago", "2026-03-01T00:00:00.000Z", "2026-03-02T00:00:00.000Z"],
    ["before the horizon", "2025-01-01T00:00:00.000Z", "2025-01-02T00:00:00.000Z"],
  ])("keeps a note and photo added since to the record the join replaced, marked %s", async (_, first, second) => {
    const remote = new MemoryRemote();
    const bare = (id: string, at: string): Visit => ({ ...visit(id, at), place: paris(id, at, PNG, null).place });
    const phone1 = await sync(visits(bare("phone", first)), remote);
    const edited = { ...phone1.persisted.visits.records[0]!, note: "typed on the phone", photos: [{ src: PNG, caption: null }], updatedAt: "2026-03-10T00:00:00.000Z" };
    let phone: StoreSnapshots = { ...phone1.persisted, visits: { ...phone1.persisted.visits, records: [edited] } };
    let laptop = (await sync(visits(bare("laptop", second)), remote)).persisted;
    expect(laptop.visits.records.map((v) => v.visitId)).toEqual(["laptop"]);

    phone = (await sync(phone, remote)).persisted;
    for (let i = 0; i < 2; i++) {
      laptop = (await sync(laptop, remote)).persisted;
      phone = (await sync(phone, remote)).persisted;
    }
    expect(phone.visits.records.map((v) => [v.note, v.photos?.length])).toEqual([["typed on the phone", 1]]);
    expect(laptop.visits).toEqual(phone.visits);
    // Settled: one more sync of each pushes nothing.
    const pushes = remote.pushes;
    await sync(laptop, remote);
    await sync(phone, remote);
    expect(remote.pushes).toBe(pushes);
  });
});

describe("the notes of two records of one place", () => {
  const record = (id: string, note: string | null, day: number) => visit(id, `2026-02-0${day}T00:00:00.000Z`, note);
  const joinedNote = (...records: [Visit, ...Visit[]]) => joinPlace(records).joined.note;

  it("are both kept, newest first, whichever record comes first", () => {
    const older = record("older", "Honeymoon", 1);
    const newer = record("newer", "Work trip", 2);
    expect(joinedNote(older, newer)).toBe("Work trip\n\nHoneymoon");
    expect(joinPlace([newer, older])).toEqual(joinPlace([older, newer]));
  });

  it("are not repeated when one holds the other, so joining again changes nothing", () => {
    const older = record("older", "Honeymoon", 1);
    const { joined } = joinPlace([record("newer", "Work trip", 2), older]);
    expect(joinPlace([joined, older]).joined).toBe(joined);
    // The older record edited since, a photo added say, is the newest of the pair.
    expect(joinedNote(joined, record("older", "Honeymoon", 3))).toBe("Work trip\n\nHoneymoon");
  });

  it("are cut at the 2000 characters a note holds, the newest whole, and still export", () => {
    const older = record("older", "🏖".repeat(1500), 1);
    const newer = record("newer", "n".repeat(1500), 2);
    const { joined } = joinPlace([newer, older]);
    expect(joined.note).toBe("n".repeat(1500) + "\n\n" + "🏖".repeat(498));
    expect(parse(serializeFile([joined])).visits.records[0]!.note).toBe(joined.note);
    expect(joinPlace([joined, older]).joined).toBe(joined);
  });
});

describe("a record a join replaced, last stamped before the tombstone horizon", () => {
  // Device B synced the visited record and still holds it; device A joins it
  // with the bare want-list mark an earlier build's race stored beside it, then
  // unmarks the place. The replaced record's tombstone must outlive the sync's
  // 90-day retirement (gcAll), or B's copy brings Paris back on both devices.
  const old = "2020-01-01T00:00:00.000Z";
  const daysAgo = (n: number) => new Date(Date.now() - n * 86_400_000).toISOString();
  const placeOf = (v: Visit) => ({ ...v, place: { kind: "city" as const, id: "2988507", name: "Paris", countryId: "FR" } });
  // The visited record both devices hold, last stamped `at`.
  const visitedRecord = (at: string): Visit => ({
    ...placeOf(visit("visited", at, "honeymoon")),
    date: "2019-08-12",
    addedAt: at,
  });
  // The want-list mark, newer, so the join keeps it and replaces the visited one.
  const mark = placeOf({ ...visit("mark", daysAgo(10)), status: "wishlist", addedAt: daysAgo(10) });
  const idStatusNote = (s: StoreSnapshots) => s.visits.records.map((v) => [v.visitId, v.status, v.note]);
  // A's unmark of the place, as removeVisit leaves the snapshot: the record
  // gone, and tombstoned as of now.
  const unmark = (s: StoreSnapshots, id: string): StoreSnapshots => ({
    ...s,
    visits: {
      records: s.visits.records.filter((v) => v.visitId !== id),
      tombstones: [...s.visits.tombstones, { id, deletedAt: new Date().toISOString() }],
    },
  });

  it.each([[old], [daysAgo(30)]])("stays deleted when the startup read joined it (stamped %s)", async (at) => {
    clearDatabases();
    useVisits.setState({ visits: [], loaded: false });
    const remote = new MemoryRemote();
    const b1 = await sync(visits(visitedRecord(at)), remote); // B pushes the visited record
    // A opens with both records on disk: the startup read joins them into the
    // mark and tombstones the visited one; A then syncs what its store holds.
    await db.putVisits([visitedRecord(at), mark]);
    await useVisits.getState().load();
    const tombstones = (await db.getAllTombstones()).map(({ id, deletedAt }) => ({ id, deletedAt }));
    const a1 = await sync({ ...emptySnapshots(), visits: { records: useVisits.getState().visits, tombstones } }, remote);
    const a2 = await sync(unmark(a1.persisted, "mark"), remote); // A unmarks Paris
    const b2 = await sync(b1.persisted, remote); // B syncs, still holding its copy
    const a3 = await sync(a2.persisted, remote); // A pulls what B pushed
    expect({ b: idStatusNote(b2.persisted), a: idStatusNote(a3.persisted) }).toEqual({ b: [], a: [] });
  });

  it.each([[old], [daysAgo(30)]])("stays deleted when a sync joined it (stamped %s)", async (at) => {
    const remote = new MemoryRemote();
    const b1 = await sync(visits(visitedRecord(at)), remote); // B pushes the visited record
    const a1 = await sync(visits(visitedRecord(at), mark), remote); // A's sync joins the pair
    expect(idStatusNote(a1.persisted)).toEqual([["mark", "visited", "honeymoon"]]);
    const a2 = await sync(unmark(a1.persisted, "mark"), remote); // A unmarks Paris
    const b2 = await sync(b1.persisted, remote); // B syncs, still holding its copy
    const a3 = await sync(a2.persisted, remote); // A pulls what B pushed
    expect({ b: idStatusNote(b2.persisted), a: idStatusNote(a3.persisted) }).toEqual({ b: [], a: [] });
  });
});

describe("a sync with nothing new to push", () => {
  const at = "2026-02-01T00:00:00.000Z";
  const FR = { kind: "country" as const, id: "FR", name: "France", countryId: "FR" };
  const JP = { kind: "country" as const, id: "JP", name: "Japan", countryId: "JP" };

  it("does not push again a record whose keys sit in another order", async () => {
    const remote = new MemoryRemote();
    // An edit appends `folder` after the other keys; the parsed file has it before
    // `photos`, so the local copy wins the tie-break on its key order alone.
    const story = {
      storyId: "s1",
      place: FR,
      date: "2026-01-20",
      title: "Paris",
      text: "t",
      photos: [{ src: "data:image/png;base64,iVBORw0KGgo=", caption: null }],
      addedAt: at,
      updatedAt: at,
      folder: "Europe",
    };
    const local: StoreSnapshots = {
      ...emptySnapshots(),
      stories: { records: [story], tombstones: [] },
    };
    for (let i = 0; i < 3; i++) await sync(local, remote);
    expect(remote.pushes).toBe(1);
  });

  it("does not push again a text the import cleans up", async () => {
    const remote = new MemoryRemote();
    const trip = {
      tripId: "t1",
      from: FR,
      to: JP,
      mode: "flight" as const,
      date: null,
      carrier: null,
      note: "Bon voyage​!",
      addedAt: at,
      updatedAt: at,
    };
    const local: StoreSnapshots = {
      ...emptySnapshots(),
      trips: { records: [trip], tombstones: [] },
    };
    for (let i = 0; i < 3; i++) await sync(local, remote);
    expect(remote.pushes).toBe(1);
  });
});
