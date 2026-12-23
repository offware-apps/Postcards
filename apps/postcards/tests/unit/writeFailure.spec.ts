import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
vi.mock("idb", () => import("./fakeIdb"));
import { clearDatabases, databases, refuseWrites, restoreWrites } from "./fakeIdb";
import { useVisits } from "../../src/lib/store/useVisits";
import { useTrips } from "../../src/lib/store/useTrips";
import { useStories } from "../../src/lib/store/useStories";
import { useToast } from "../../src/lib/store/useToast";
import { useSettings } from "../../src/lib/store/useSettings";
import { en } from "../../src/lib/i18n/en";

// A write the device refuses (storage full, or iOS dropping the connection) must
// put the screen back to what is stored and say so, not leave an edit on screen
// that a reload drops.

(globalThis as { indexedDB?: unknown }).indexedDB = {};
const PARIS = { kind: "city" as const, id: "2988507", name: "Paris", countryId: "FR" };
const LYON = { kind: "city" as const, id: "2996944", name: "Lyon", countryId: "FR" };

const rowsOf = (objectStore: string) => databases.get("postcards")!.get(objectStore)!;
const toastMessage = () => useToast.getState().toast?.message;

beforeEach(async () => {
  clearDatabases();
  useVisits.setState({ visits: [], loaded: false });
  useTrips.setState({ trips: [], loaded: false });
  useStories.setState({ stories: [], loaded: false });
  useSettings.setState({ locale: "en" });
  await useVisits.getState().load(); // opens the database, so its object stores exist
  useToast.setState({ toast: null });
});

afterEach(restoreWrites);

describe("a visit write the device refuses", () => {
  it("puts back the earlier note and says the change was not saved", async () => {
    const v = (await useVisits.getState().addVisit({ place: PARIS, note: "first" }))!;
    refuseWrites("visits");
    await useVisits.getState().setDetails(v.visitId, { note: "a memory" });
    expect(useVisits.getState().visits[0]!.note).toBe("first");
    expect((rowsOf("visits").get(v.visitId) as { note: string }).note).toBe("first");
    expect(toastMessage()).toBe(en["storage.saveFailed"]);
  });

  it("takes an added place back off the list", async () => {
    refuseWrites("visits");
    await useVisits.getState().addVisit({ place: PARIS });
    expect(useVisits.getState().visits).toEqual([]);
    expect(toastMessage()).toBe(en["storage.saveFailed"]);
  });

  it("puts back a want-list place that marking visited would have changed", async () => {
    await useVisits.getState().addVisit({ place: PARIS, status: "wishlist" });
    refuseWrites("visits");
    await useVisits.getState().toggleVisit(PARIS);
    expect(useVisits.getState().visits.map((x) => x.status)).toEqual(["wishlist"]);
  });

  it("puts back a place starred while an import that changes nothing on it is refused too", async () => {
    await useVisits.getState().addVisit({ place: PARIS, date: "2024-01-01" });
    refuseWrites("visits");
    await Promise.all([
      useVisits.getState().mergeVisits([
        { place: PARIS, status: "visited" },
        { place: LYON, status: "visited" },
      ]),
      useVisits.getState().toggleFavorite(PARIS),
    ]);
    expect(useVisits.getState().visits.map((x) => [x.place.id, !!x.favorite])).toEqual([[PARIS.id, false]]);
  });

  it("takes an undone removal back off the list", async () => {
    const v = (await useVisits.getState().addVisit({ place: PARIS }))!;
    const removed = useVisits.getState().visits[0]!;
    await useVisits.getState().removeVisit(v.visitId);
    refuseWrites("visits");
    await useVisits.getState().restoreVisit(removed);
    expect(useVisits.getState().visits).toEqual([]);
    expect(rowsOf("tombstones").size).toBe(1);
    expect(toastMessage()).toBe(en["storage.saveFailed"]);
  });

  it("keeps a place marked again when its undo is refused", async () => {
    const first = (await useVisits.getState().addVisit({ place: PARIS, note: "first" }))!;
    await useVisits.getState().removeVisit(first.visitId);
    const again = (await useVisits.getState().addVisit({ place: PARIS, note: "again" }))!;
    // Full storage refuses a new record and still takes a delete.
    const refused = vi.spyOn(rowsOf("visits"), "set").mockImplementation(() => {
      throw new DOMException("The quota has been exceeded.", "QuotaExceededError");
    });
    expect(await useVisits.getState().restoreVisit(first)).toBe(false);
    refused.mockRestore();
    expect(useVisits.getState().visits.map((x) => x.note)).toEqual(["again"]);
    expect([...rowsOf("visits").keys()]).toEqual([again.visitId]);
  });

  it("puts a removed place back, and writes no tombstone for it", async () => {
    const v = (await useVisits.getState().addVisit({ place: PARIS }))!;
    refuseWrites("visits");
    await useVisits.getState().removeVisit(v.visitId);
    expect(useVisits.getState().visits.map((x) => x.visitId)).toEqual([v.visitId]);
    expect(rowsOf("tombstones").size).toBe(0);
    expect(toastMessage()).toBe(en["storage.saveFailed"]);
  });

  it("keeps a place gone, and the screen's Undo, when only its tombstone fails", async () => {
    const v = (await useVisits.getState().addVisit({ place: PARIS }))!;
    refuseWrites("tombstones");
    // The shape of every Remove button: fire the removal, then show its Undo.
    const removal = useVisits.getState().removeVisit(v.visitId);
    useToast.getState().show("Removed Paris", () => useVisits.getState().restoreVisit(v));
    expect(await removal).toBe(true);
    expect(useVisits.getState().visits).toEqual([]);
    expect(rowsOf("visits").has(v.visitId)).toBe(false);
    expect(toastMessage()).toBe("Removed Paris");
    expect(useToast.getState().toast?.undo).toBeTypeOf("function");
  });

  it("drops what a failed import added and puts back what it updated", async () => {
    const v = (await useVisits.getState().addVisit({ place: PARIS, status: "wishlist" }))!;
    refuseWrites("visits");
    await useVisits.getState().mergeVisits([
      { place: PARIS, status: "visited" },
      { place: LYON, status: "visited" },
    ]);
    expect(useVisits.getState().visits.map((x) => [x.visitId, x.status])).toEqual([
      [v.visitId, "wishlist"],
    ]);
  });

  it("leaves another place's write that landed meanwhile", async () => {
    const paris = (await useVisits.getState().addVisit({ place: PARIS, note: "paris" }))!;
    const lyon = (await useVisits.getState().addVisit({ place: LYON, note: "lyon" }))!;
    refuseWrites("visits", 1);
    // Both edits show at once; the Paris write is refused, the Lyon one lands.
    await Promise.all([
      useVisits.getState().setDetails(paris.visitId, { note: "paris, lost" }),
      useVisits.getState().setDetails(lyon.visitId, { note: "lyon, saved" }),
    ]);
    const notes = Object.fromEntries(useVisits.getState().visits.map((x) => [x.visitId, x.note]));
    expect(notes).toEqual({ [paris.visitId]: "paris", [lyon.visitId]: "lyon, saved" });
    expect((rowsOf("visits").get(lyon.visitId) as { note: string }).note).toBe("lyon, saved");
  });

  it("leaves a later edit of the same place that landed", async () => {
    const v = (await useVisits.getState().addVisit({ place: PARIS, note: "first" }))!;
    refuseWrites("visits", 1);
    await Promise.all([
      useVisits.getState().setDetails(v.visitId, { note: "second, lost" }),
      useVisits.getState().setDetails(v.visitId, { note: "third, saved" }),
    ]);
    expect(useVisits.getState().visits[0]!.note).toBe("third, saved");
    expect((rowsOf("visits").get(v.visitId) as { note: string }).note).toBe("third, saved");
  });

  it("ends on the stored note when two edits of one place are both refused", async () => {
    const v = (await useVisits.getState().addVisit({ place: PARIS, note: "first" }))!;
    refuseWrites("visits");
    await Promise.all([
      useVisits.getState().setDetails(v.visitId, { note: "second, lost" }),
      useVisits.getState().setDetails(v.visitId, { note: "third, lost" }),
    ]);
    expect(useVisits.getState().visits[0]!.note).toBe("first");
    expect((rowsOf("visits").get(v.visitId) as { note: string }).note).toBe("first");
  });

  it("shows no photo the disk lacks when a photo add and a star are both refused", async () => {
    const v = (await useVisits.getState().addVisit({ place: PARIS }))!;
    refuseWrites("visits");
    const photo = { src: "data:image/png;base64,AAAA", caption: null };
    await Promise.all([
      useVisits.getState().addPhotos(v.visitId, [photo]),
      useVisits.getState().toggleFavorite(PARIS),
    ]);
    const shown = useVisits.getState().visits[0]!;
    expect([shown.photos?.length ?? 0, shown.favorite]).toEqual([0, false]);
    expect((rowsOf("visits").get(v.visitId) as { photos?: unknown[] }).photos ?? []).toEqual([]);
  });
});

describe("a trip write the device refuses", () => {
  const trip = { from: PARIS, to: LYON, mode: "train" as const, note: "first" };

  it("puts back the earlier trip", async () => {
    const t = (await useTrips.getState().addTrip(trip))!;
    refuseWrites("trips");
    await useTrips.getState().updateTrip(t.tripId, { note: "edited" });
    expect(useTrips.getState().trips[0]!.note).toBe("first");
    expect((rowsOf("trips").get(t.tripId) as { note: string }).note).toBe("first");
    expect(toastMessage()).toBe(en["storage.saveFailed"]);
  });

  it("takes an added trip back off the list", async () => {
    refuseWrites("trips");
    await useTrips.getState().addTrip(trip);
    expect(useTrips.getState().trips).toEqual([]);
    expect(toastMessage()).toBe(en["storage.saveFailed"]);
  });

  it("puts a removed trip back", async () => {
    const t = (await useTrips.getState().addTrip(trip))!;
    refuseWrites("trips");
    await useTrips.getState().removeTrip(t.tripId);
    expect(useTrips.getState().trips.map((x) => x.tripId)).toEqual([t.tripId]);
    expect(rowsOf("tombstones").size).toBe(0);
    expect(toastMessage()).toBe(en["storage.saveFailed"]);
  });

  it("keeps a trip gone, and the screen's Undo, when only its tombstone fails", async () => {
    const t = (await useTrips.getState().addTrip(trip))!;
    refuseWrites("tombstones");
    // The shape of every Remove button, with a stand-in for its message.
    const removal = useTrips.getState().removeTrip(t.tripId);
    useToast.getState().show("Removed trip", () => useTrips.getState().restoreTrip(t));
    expect(await removal).toBe(true);
    expect(rowsOf("trips").has(t.tripId)).toBe(false);
    expect(toastMessage()).toBe("Removed trip");
    expect(useToast.getState().toast?.undo).toBeTypeOf("function");
  });
});

describe("a postcard write the device refuses", () => {
  const story = { place: PARIS, date: "2024-05-01", title: "Paris", text: "first" };

  it("puts back the earlier postcard", async () => {
    const s = (await useStories.getState().addStory(story))!;
    refuseWrites("stories");
    await useStories.getState().updateStory(s.storyId, { text: "edited" });
    expect(useStories.getState().stories[0]!.text).toBe("first");
    expect((rowsOf("stories").get(s.storyId) as { text: string }).text).toBe("first");
    expect(toastMessage()).toBe(en["storage.saveFailed"]);
  });

  it("takes an added postcard back off the list", async () => {
    refuseWrites("stories");
    await useStories.getState().addStory(story);
    expect(useStories.getState().stories).toEqual([]);
    expect(toastMessage()).toBe(en["storage.saveFailed"]);
  });

  it("puts a removed postcard back", async () => {
    const s = (await useStories.getState().addStory(story))!;
    refuseWrites("stories");
    await useStories.getState().removeStory(s.storyId);
    expect(useStories.getState().stories.map((x) => x.storyId)).toEqual([s.storyId]);
    expect(rowsOf("tombstones").size).toBe(0);
    expect(toastMessage()).toBe(en["storage.saveFailed"]);
  });

  it("keeps a postcard gone, and the screen's Undo, when only its tombstone fails", async () => {
    const s = (await useStories.getState().addStory(story))!;
    refuseWrites("tombstones");
    // The shape of every Remove button, with a stand-in for its message.
    const removal = useStories.getState().removeStory(s.storyId);
    useToast.getState().show("Removed postcard", () => useStories.getState().restoreStory(s));
    expect(await removal).toBe(true);
    expect(rowsOf("stories").has(s.storyId)).toBe(false);
    expect(toastMessage()).toBe("Removed postcard");
    expect(useToast.getState().toast?.undo).toBeTypeOf("function");
  });
});
