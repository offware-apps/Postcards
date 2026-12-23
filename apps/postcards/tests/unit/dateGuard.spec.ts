import { describe, it, expect, vi, beforeEach } from "vitest";
vi.mock("idb", () => import("./fakeIdb"));
import { clearDatabases } from "./fakeIdb";
import { serializeFile } from "../../src/features/backup/exportJson";
import { useVisits } from "../../src/lib/store/useVisits";
import { useTrips } from "../../src/lib/store/useTrips";
import { useStories } from "../../src/lib/store/useStories";

// The stores run on the in-memory IndexedDB of fakeIdb; `indexedDB` only has to exist.
(globalThis as { indexedDB?: unknown }).indexedDB = {};
// What Chromium's <input type=date> yields when a five-digit year is typed. The file
// schema refuses it, so a store that kept it would make `serializeFile` throw.
const BAD = "20245-05-01";
const PARIS = { kind: "city" as const, id: "2988507", name: "Paris", countryId: "FR" };
const LYON = { kind: "city" as const, id: "2996944", name: "Lyon", countryId: "FR" };
const FR = { kind: "country" as const, id: "FR", name: "France", countryId: "FR" };
// Builds the backup file from the stores; `serializeFile` validates it and throws on a refused date.
const backup = () =>
  serializeFile(useVisits.getState().visits, useTrips.getState().trips, useStories.getState().stories);

beforeEach(() => {
  clearDatabases();
  useVisits.setState({ visits: [], loaded: true });
  useTrips.setState({ trips: [], loaded: true });
  useStories.setState({ stories: [], loaded: true });
});

describe("a date the file schema refuses is not stored", () => {
  it("setDetails keeps the stored visit date, and an empty one still clears", async () => {
    const v = await useVisits.getState().addVisit({ place: PARIS, date: "2024-05-01" });
    await useVisits.getState().setDetails(v!.visitId, { date: BAD });
    expect(useVisits.getState().visits[0]!.date).toBe("2024-05-01");
    await useVisits.getState().setDetails(v!.visitId, { date: "2024-02-30" });
    expect(useVisits.getState().visits[0]!.date).toBe("2024-05-01");
    expect(() => backup()).not.toThrow();
    await useVisits.getState().setDetails(v!.visitId, { date: "2024-06-02" });
    expect(useVisits.getState().visits[0]!.date).toBe("2024-06-02");
    await useVisits.getState().setDetails(v!.visitId, { date: null });
    expect(useVisits.getState().visits[0]!.date).toBeNull();
  });

  it("addVisit and mergeVisits read a refused date as none", async () => {
    const v = await useVisits.getState().addVisit({ place: PARIS, status: "wishlist", date: BAD });
    expect(v!.date).toBeNull();
    await useVisits.getState().mergeVisits([
      { place: PARIS, status: "visited", date: BAD },
      { place: FR, status: "visited", date: BAD },
    ]);
    expect(useVisits.getState().visits.map((x) => x.date)).toEqual([null, null]);
    expect(() => backup()).not.toThrow();
  });

  it("updateTrip keeps the stored trip date and per-stop dates", async () => {
    const t = await useTrips.getState().addTrip({
      from: FR,
      to: PARIS,
      stops: [FR, PARIS],
      stopDates: ["2024-05-01", "2024-05"],
      date: "2024-05-01",
    });
    await useTrips.getState().updateTrip(t!.tripId, { date: BAD, stopDates: [BAD, "2024-06"] });
    const after = useTrips.getState().trips[0]!;
    expect(after.date).toBe("2024-05-01");
    expect(after.stopDates).toEqual(["2024-05-01", "2024-06"]);
    expect(() => backup()).not.toThrow();
    await useTrips.getState().updateTrip(t!.tripId, { date: "2024" });
    expect(useTrips.getState().trips[0]!.date).toBe("2024");
    await useTrips.getState().updateTrip(t!.tripId, { date: null });
    expect(useTrips.getState().trips[0]!.date).toBeNull();
  });

  it("updateTrip that also changes the stops reads a refused stop date as none", async () => {
    const t = await useTrips.getState().addTrip({
      from: FR,
      to: PARIS,
      stops: [FR, PARIS],
      stopDates: ["2024-05-01", "2024-05"],
    });
    // A stop is put in front, so position 0 is no longer the stop that held "2024-05-01".
    await useTrips.getState().updateTrip(t!.tripId, {
      stops: [LYON, FR, PARIS],
      stopDates: [BAD, "2024-05-01", "2024-05"],
    });
    expect(useTrips.getState().trips[0]!.stopDates).toEqual([null, "2024-05-01", "2024-05"]);
    expect(() => backup()).not.toThrow();
  });

  it("updateTrip from the trip composer keeps an unmoved stop's date and the trip's", async () => {
    const stops = [LYON, PARIS, FR];
    const t = await useTrips.getState().addTrip({
      from: LYON,
      to: FR,
      stops,
      stopDates: ["2024-05-01", "2024-05-03", null],
      date: "2024-05-01",
    });
    // The composer always sends `stops`, and dates the trip by the first dated stop as typed.
    await useTrips.getState().updateTrip(t!.tripId, {
      stops,
      stopDates: [BAD, "2024-05-03", null],
      date: BAD,
    });
    const after = useTrips.getState().trips[0]!;
    expect(after.stopDates).toEqual(["2024-05-01", "2024-05-03", null]);
    expect(after.date).toBe("2024-05-01");
    expect(() => backup()).not.toThrow();
  });

  it("updateTrip that moves the stops dates the trip by its first surviving stop date", async () => {
    const t = await useTrips.getState().addTrip({
      from: LYON,
      to: FR,
      stops: [LYON, PARIS, FR],
      stopDates: ["2024-05-01", "2024-05-03", null],
      date: "2024-05-01",
    });
    await useTrips.getState().updateTrip(t!.tripId, {
      stops: [PARIS, LYON, FR],
      stopDates: [BAD, "2024-05-02", null],
      date: BAD,
    });
    const after = useTrips.getState().trips[0]!;
    expect(after.stopDates).toEqual([null, "2024-05-02", null]);
    expect(after.date).toBe("2024-05-02"); // not the old "2024-05-01", which no stop carries now
    // Every stop date refused: no stop carries a day, so the trip is undated, as addTrip does.
    await useTrips.getState().updateTrip(t!.tripId, {
      stops: [LYON, PARIS, FR],
      stopDates: [BAD, BAD, null],
      date: BAD,
    });
    expect(useTrips.getState().trips[0]!.date).toBeNull();
    expect(() => backup()).not.toThrow();
  });

  it("updateTrip keeps the only date of a trip with no stop dates when its first stop is mistyped", async () => {
    // A trip saved before per-stop dates: stops and a date, no stopDates. The composer
    // opens it with that date on the first stop (or as a year chip) and sends it back.
    for (const stored of ["2024-03-10", "2024"]) {
      useTrips.setState({ trips: [], loaded: true });
      const stops = [LYON, PARIS, FR];
      const t = await useTrips.getState().addTrip({ from: LYON, to: FR, stops, date: stored });
      expect(t!.stopDates).toBeUndefined();
      await useTrips.getState().updateTrip(t!.tripId, { stops, stopDates: [BAD, null, null], date: BAD });
      const after = useTrips.getState().trips[0]!;
      expect(after.date).toBe(stored);
      expect(after.stopDates).toBeUndefined(); // no stop kept a day, so the key goes
      expect(() => backup()).not.toThrow();
    }
  });

  it("updateTrip undates a trip whose stored stop dates are all refused, but not one that held none", async () => {
    const stops = [LYON, PARIS, FR];
    const edit = { stops, stopDates: [BAD, null, null], date: BAD };
    const t = await useTrips.getState().addTrip({ from: LYON, to: FR, stops, stopDates: ["2024-05-01", null, null], date: "2024-05-01" });
    // The first stop's stored day is kept by position, so it survives: not undated.
    await useTrips.getState().updateTrip(t!.tripId, edit);
    expect(useTrips.getState().trips[0]!.date).toBe("2024-05-01");
    // Stops moved, so no stored stop date carries over and none is left: undated.
    await useTrips.getState().updateTrip(t!.tripId, { ...edit, stops: [PARIS, LYON, FR] });
    expect(useTrips.getState().trips[0]!.date).toBeNull();
    // A stored all-null stopDates array held no date, like an absent one: the date stays.
    const stored = { ...useTrips.getState().trips[0]!, date: "2024", stopDates: [null, null, null] };
    useTrips.setState({ trips: [stored] });
    await useTrips.getState().updateTrip(t!.tripId, edit);
    expect(useTrips.getState().trips[0]!.date).toBe("2024");
  });

  it("addTrip reads a refused stop date as none, and dates the trip by the first one left", async () => {
    await useTrips.getState().addTrip({
      from: FR,
      to: PARIS,
      stops: [FR, PARIS],
      stopDates: [BAD, "2024-06"],
      date: BAD,
    });
    const t = useTrips.getState().trips[0]!;
    expect(t.date).toBe("2024-06");
    expect(t.stopDates).toEqual([null, "2024-06"]);
    expect(() => backup()).not.toThrow();
  });

  it("addTrip reads a refused date as none when no stop date is left", async () => {
    await useTrips.getState().addTrip({ from: FR, to: PARIS, stops: [FR, PARIS], stopDates: [BAD, null], date: BAD });
    expect(useTrips.getState().trips[0]!.date).toBeNull();
    expect(() => backup()).not.toThrow();
  });

  it("updateStory keeps the stored date and range end", async () => {
    const s = await useStories.getState().addStory({
      place: PARIS,
      date: "2024-05-01",
      endDate: "2024-05-03",
      title: "Paris",
      text: "",
    });
    await useStories.getState().updateStory(s!.storyId, { date: BAD, endDate: BAD });
    const after = useStories.getState().stories[0]!;
    expect(after.date).toBe("2024-05-01");
    expect(after.endDate).toBe("2024-05-03");
    expect(() => backup()).not.toThrow();
    await useStories.getState().updateStory(s!.storyId, { endDate: undefined });
    expect(useStories.getState().stories[0]!.endDate).toBeUndefined();
  });

  it("addStory refuses a bad day and drops a bad range end", async () => {
    await expect(
      useStories.getState().addStory({ place: PARIS, date: BAD, title: "Paris", text: "" }),
    ).rejects.toThrow("not a calendar day");
    expect(useStories.getState().stories).toEqual([]);
    const s = await useStories
      .getState()
      .addStory({ place: PARIS, date: "2024-05-01", endDate: BAD, title: "Paris", text: "" });
    expect(s!.endDate).toBeUndefined();
    expect(() => backup()).not.toThrow();
  });
});
