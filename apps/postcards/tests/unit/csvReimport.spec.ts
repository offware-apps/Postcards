import { describe, it, expect, vi, beforeEach } from "vitest";
vi.mock("idb", () => import("./fakeIdb"));
import { clearDatabases } from "./fakeIdb";
import { getReferenceData } from "../../src/lib/reference/referenceData";
import { parsePlacesCsv } from "../../src/features/backup/importCsv";
import { serializePlacesCsv } from "../../src/features/backup/exportCsv";
import { useVisits } from "../../src/lib/store/useVisits";

(globalThis as { indexedDB?: unknown }).indexedDB = {};

const ref = getReferenceData();

beforeEach(async () => {
  clearDatabases();
  useVisits.setState({ visits: [], loaded: false });
  await useVisits.getState().load();
});

async function markThreePlaces() {
  const airport = ref.allAirports()[0]!;
  const city = ref.cityById(ref.citiesOf("FR")[0]!.id)!;
  const add = useVisits.getState().addVisit;
  await add({
    place: { kind: "airport", id: airport.id, name: airport.name, countryId: airport.countryIso2 },
  });
  await add({ place: { kind: "city", id: city.id, name: city.name, countryId: "FR" } });
  await add({
    place: { kind: "custom", id: "my-cabin", name: "Our cabin", countryId: "FR", lat: 45, lon: 6 },
  });
}

// The export names each place but not its kind or id, so importing it back has
// to recognise the places it came from.
describe("re-importing the app's own places CSV", () => {

  it("updates the three places it came from and keeps each one's coordinates", async () => {
    await markThreePlaces();
    const before = useVisits.getState().visits.map((v) => v.place);
    const csv = serializePlacesCsv(useVisits.getState().visits, ref);

    const { places } = parsePlacesCsv(csv, ref, useVisits.getState().visits);
    const result = await useVisits.getState().mergeVisits(places);

    expect(result).toEqual({ added: 0, updated: 3 });
    const after = useVisits.getState().visits.map((v) => v.place);
    expect(after).toEqual(before);
    for (const p of after) {
      expect(typeof p.lat).toBe("number");
      expect(typeof p.lon).toBe("number");
    }
  });

  it("still adds a place from another file that no visit matches", async () => {
    await markThreePlaces();
    const csv = [
      "lat;lon;country;city;been",
      '45.5;6.5;"fr";"Our cabin";"been"', // same name, tens of km from the stored cabin
      '10;20;"fr";"Elsewhere";"been"',
    ].join("\n");
    const { places } = parsePlacesCsv(csv, ref, useVisits.getState().visits);
    const result = await useVisits.getState().mergeVisits(places);
    expect(result).toEqual({ added: 2, updated: 0 });
    expect(useVisits.getState().visits).toHaveLength(5);
  });

  it("matches a visit with the same name within 0.1 km, not beyond", async () => {
    await markThreePlaces();
    const visits = useVisits.getState().visits;
    const cabin = visits.find((v) => v.place.id === "my-cabin")!.place;
    // 0.0005 degrees of latitude is about 0.06 km, 0.002 about 0.2 km.
    const near = parsePlacesCsv('lat;lon;country;city;been\n45.0005;6;"fr";"our cabin";"been"\n', ref, visits);
    // A custom pin takes the row's coordinates, so a pin moved within 0.1 km moves.
    expect(near.places[0]!.place).toEqual({ ...cabin, lat: 45.0005, lon: 6 });
    const far = parsePlacesCsv('lat;lon;country;city;been\n45.002;6;"fr";"our cabin";"been"\n', ref, visits);
    expect(far.places[0]!.place.id).toBe("csv:FR:our-cabin");
    // The same spot under another country or another name is another place.
    const other = parsePlacesCsv(
      'lat;lon;country;city;been\n45;6;"it";"Our cabin";"been"\n45;6;"fr";"Their cabin";"been"\n',
      ref,
      visits,
    );
    expect(other.places.map((p) => p.place.id)).toEqual(["csv:IT:our-cabin", "csv:FR:their-cabin"]);
  });

  it("moves a custom pin the CSV corrects by under 0.1 km, and keeps a city where the reference puts it", async () => {
    await markThreePlaces();
    const city = useVisits.getState().visits.find((v) => v.place.kind === "city")!.place;
    const csv = [
      "lat;lon;country;city;been",
      '45.0005;6;"fr";"Our cabin";"been"', // 0.06 km north of the stored cabin
      // The same city 0.56 km north of where the reference puts it.
      `${city.lat! + 0.005};${city.lon};"fr";"${city.name}";"been"`,
    ].join("\n");
    const { places } = parsePlacesCsv(csv, ref, useVisits.getState().visits);
    expect(await useVisits.getState().mergeVisits(places)).toEqual({ added: 0, updated: 2 });
    const visits = useVisits.getState().visits;
    expect(visits.find((v) => v.place.id === "my-cabin")!.place.lat).toBe(45.0005);
    expect(visits.find((v) => v.place.kind === "city")!.place.lat).toBe(city.lat);
  });

  // The file may be older than the last edits made in the app.
  it("keeps a visited status, a star and a date set since the file was exported", async () => {
    const { addVisit, toggleFavorite } = useVisits.getState();
    const place = { kind: "custom" as const, id: "my-cabin", name: "Our cabin", countryId: "FR", lat: 45, lon: 6 };
    await addVisit({ place, status: "wishlist", date: "2020-01-01" });
    const csv = serializePlacesCsv(useVisits.getState().visits, ref);
    await addVisit({ place, status: "visited", date: "2026-06-01" });
    await toggleFavorite(place);
    const { places } = parsePlacesCsv(csv, ref, useVisits.getState().visits);
    expect(await useVisits.getState().mergeVisits(places)).toEqual({ added: 0, updated: 1 });
    const [cabin] = useVisits.getState().visits;
    expect([cabin!.status, cabin!.favorite, cabin!.date]).toEqual(["visited", true, "2026-06-01"]);
  });

  it("still marks a wishlist place visited, stars it and fills its empty date", async () => {
    const place = { kind: "custom" as const, id: "my-cabin", name: "Our cabin", countryId: "FR", lat: 45, lon: 6 };
    await useVisits.getState().addVisit({ place, status: "wishlist" });
    const csv = 'lat;lon;country;city;been;date\n45;6;"fr";"Our cabin";"been,fave";2024-05-01\n';
    const { places } = parsePlacesCsv(csv, ref, useVisits.getState().visits);
    await useVisits.getState().mergeVisits(places);
    const [cabin] = useVisits.getState().visits;
    expect([cabin!.status, cabin!.favorite, cabin!.date]).toEqual(["visited", true, "2024-05-01"]);
  });

  describe("with two pins named Beach 1.4 km apart", () => {
    const beach = (id: string, lat: number, lon: number) => ({ kind: "custom" as const, id, name: "Beach", countryId: "FR", lat, lon });
    const row = (lat: number, lon: number) => `${lat};${lon};"fr";"Beach";"been"\n`;
    const latitudes = () => useVisits.getState().visits.map((v) => v.place.lat);
    const importRows = async (rows: string) => {
      const { places } = parsePlacesCsv("lat;lon;country;city;been\n" + rows, ref, useVisits.getState().visits);
      return useVisits.getState().mergeVisits(places);
    };

    // The pin an earlier import made has the id a row's name gives; one the app made has its own.
    it.each(["my-beach", "csv:FR:beach"])("adds the second beside the stored one (id %s)", async (id) => {
      await useVisits.getState().addVisit({ place: beach(id, 43.5, 7.0) });
      const rows = row(43.5, 7.0) + row(43.51, 7.01);
      expect(await importRows(rows)).toEqual({ added: 1, updated: 1 });
      expect(latitudes()).toEqual([43.5, 43.51]);
      expect(await importRows(rows)).toEqual({ added: 0, updated: 2 });
      expect(latitudes()).toEqual([43.5, 43.51]);
    });

    // A long name, and one with no letter, too: an id holds 64 characters at most.
    it.each(["Beach", "Appartement de vacances chez Marguerite et Jean-Pierre", "★"])(
      "restores both on a device with no visits, once (%s)",
      async (name) => {
        const rows = (row(-43.5, -107.0) + row(-43.51, -107.01)).replaceAll("Beach", name);
        expect(await importRows(rows)).toEqual({ added: 2, updated: 0 });
        expect(await importRows(rows)).toEqual({ added: 0, updated: 2 });
        expect(latitudes()).toEqual([-43.5, -43.51]);
      },
    );
  });

  // A new stamp would win the next sync over an edit made on another device.
  it("leaves the stamp of a place it changes nothing on", async () => {
    await markThreePlaces();
    const before = useVisits.getState().visits;
    const { places } = parsePlacesCsv(serializePlacesCsv(before, ref), ref, before);
    expect(await useVisits.getState().mergeVisits(places)).toEqual({ added: 0, updated: 3 });
    expect(useVisits.getState().visits).toEqual(before);
  });

  it("adds a name in another script instead of matching a different name 0.5 km away", async () => {
    const home = { kind: "custom" as const, id: "custom-home", name: "我的家", countryId: "CN", lat: 31.2304, lon: 121.4737 };
    await useVisits.getState().addVisit({ place: home, favorite: true });
    const csv = 'lat;lon;country;city;been\n31.235;121.4737;"cn";"公园";"want"\n'; // 0.5 km away
    const { places } = parsePlacesCsv(csv, ref, useVisits.getState().visits);
    expect(places[0]!.place.id).not.toBe("custom-home");
    expect(await useVisits.getState().mergeVisits(places)).toEqual({ added: 1, updated: 0 });
    // The home pin keeps the status and star the "want" row would have replaced.
    const stored = useVisits.getState().visits.find((v) => v.place.id === "custom-home")!;
    expect(stored.status).toBe("visited");
    expect(stored.favorite).toBe(true);
  });

  // A place the loaded reference lacks (a town only the full gazetteer holds, a
  // station source not loaded) keeps the coordinate it was saved with, and the
  // export has to write it for the row to find its place again.
  it("brings back a city and a station the reference does not hold as the same two places", async () => {
    expect(ref.cityById("990000001")).toBeUndefined();
    expect(ref.stationById("Q999999999")).toBeUndefined();
    const add = useVisits.getState().addVisit;
    await add({ place: { kind: "city", id: "990000001", name: "Tinyville", countryId: "FR", lat: 45.9, lon: 6.1 } });
    await add({
      place: { kind: "station", id: "Q999999999", name: "Gare de Tinyville", countryId: "FR", lat: 45.9, lon: 6.1 },
    });
    const before = useVisits.getState().visits.map((v) => v.place);
    const csv = serializePlacesCsv(useVisits.getState().visits, ref);
    expect(csv).toContain('45.9;6.1;"fr";"Tinyville"');
    const { places } = parsePlacesCsv(csv, ref, useVisits.getState().visits);
    expect(await useVisits.getState().mergeVisits(places)).toEqual({ added: 0, updated: 2 });
    expect(useVisits.getState().visits.map((v) => v.place)).toEqual(before);
  });

  // The export writes the reference coordinate, not a saved one the reference data
  // has since moved, and the row has to find its place by that same coordinate.
  it("brings back an airport whose saved coordinate is 5 km from the reference one", async () => {
    const airport = ref.allAirports()[0]!;
    const place = { kind: "airport" as const, id: airport.id, name: airport.name, countryId: airport.countryIso2 };
    await useVisits.getState().addVisit({ place: { ...place, lat: airport.lat - 0.05, lon: airport.lon } });
    const csv = serializePlacesCsv(useVisits.getState().visits, ref);
    expect(csv).toContain(`${airport.lat};${airport.lon};`);
    const { places } = parsePlacesCsv(csv, ref, useVisits.getState().visits);
    expect(await useVisits.getState().mergeVisits(places)).toEqual({ added: 0, updated: 1 });
  });
});

describe("mergeVisits keeps the stored coordinates", () => {
  it("an incoming place with no coordinates leaves the stored ones", async () => {
    const city = ref.cityById(ref.citiesOf("FR")[0]!.id)!;
    const place = { kind: "city" as const, id: city.id, name: city.name, countryId: "FR" };
    await useVisits.getState().addVisit({ place });
    await useVisits.getState().mergeVisits([{ place, status: "visited" }]);
    const stored = useVisits.getState().visits[0]!.place;
    expect(stored.lat).toBe(city.lat);
    expect(stored.lon).toBe(city.lon);
  });

  it("a stored city with no coordinate gets the reference one when a row updates it", async () => {
    const city = ref.cityById(ref.citiesOf("FR")[0]!.id)!;
    const place = { kind: "city" as const, id: city.id, name: city.name, countryId: "FR" };
    await useVisits.getState().addVisit({ place });
    // addVisit stamped the coordinate; put back the bare place, as an older record has it.
    useVisits.setState({
      visits: useVisits.getState().visits.map((v) => ({ ...v, place })),
    });
    expect(useVisits.getState().visits[0]!.place.lat).toBeUndefined();
    await useVisits.getState().mergeVisits([{ place, status: "visited" }]);
    const stored = useVisits.getState().visits[0]!.place;
    expect(stored.lat).toBe(city.lat);
    expect(stored.lon).toBe(city.lon);
  });
});

describe("a row whose name is in a non-Latin script", () => {
  // The core set the tests load holds only Latin names (the full gazetteer holds
  // Cyrillic ones), so a proxy of the reference data answers citiesOf for MK and BY
  // with these (its other methods, cityById included, still read the real data).
  const city = (id: string, name: string, cc: string, lat: number, lon: number) => ({
    id,
    name,
    countryIso2: cc,
    subdivisionId: `${cc}-01`,
    lat,
    lon,
    population: 1000,
  });
  const extra: Record<string, ReturnType<typeof city>[]> = {
    MK: [
      city("990000101", "Арачиново", "MK", 42, 21.5),
      city("990000102", "Сопиште", "MK", 42.01, 21.5),
      city("990000201", "Старо Нагоричане", "MK", 42.2, 21.8),
    ],
    BY: [city("990000203", "Минск", "BY", 53.9, 27.56), city("990000202", "Октябрьский", "BY", 52.6, 28.9)],
  };
  const withCyrillic = new Proxy(ref, {
    get(target, key) {
      if (key === "citiesOf") return (cc: string) => extra[cc] ?? target.citiesOf(cc);
      const value = Reflect.get(target, key, target);
      return typeof value === "function" ? value.bind(target) : value;
    },
  });
  const rowAt = (cc: string, name: string, lat: number, lon: number) =>
    `lat;lon;country;city;been\n${lat};${lon};"${cc}";"${name}";"been"\n`;
  // A row with no coordinates picks its city by name alone: the first city of the
  // country is the wrong one unless the name is compared.
  const rowNoCoord = (cc: string, name: string) =>
    `lat;lon;country;city;been\n;;"${cc}";"${name}";"been"\n`;
  const pin = (id: string, name: string, lat: number, lon: number) => ({
    kind: "custom" as const,
    id,
    name,
    countryId: "RU",
    lat,
    lon,
  });

  it("is not taken for a city of another name", () => {
    const { places } = parsePlacesCsv(rowAt("mk", "Охрид", 42, 21.5), withCyrillic, []);
    expect(places[0]!.place.kind).toBe("custom");
  });

  it("still resolves to the city of the same name, not the first city of the country", () => {
    const { places } = parsePlacesCsv(rowNoCoord("mk", "Сопиште"), withCyrillic, []);
    expect(places[0]!.place).toMatchObject({ kind: "city", id: "990000102" });
  });

  it("spelled with a hyphen where the gazetteer has a space finds the city", () => {
    const { places } = parsePlacesCsv(rowNoCoord("mk", "Старо-Нагоричане"), withCyrillic, []);
    expect(places[0]!.place).toMatchObject({ kind: "city", id: "990000201" });
  });

  it("spelled in NFD where the gazetteer is NFC finds the city", () => {
    const { places } = parsePlacesCsv(rowNoCoord("by", "Октябрьский".normalize("NFD")), withCyrillic, []);
    expect(places[0]!.place).toMatchObject({ kind: "city", id: "990000202" });
  });

  it("re-imported from the app's own export updates the pin it came from", async () => {
    await useVisits.getState().addVisit({ place: pin("dacha", "Дача", 55.75, 37.62), favorite: true });
    const csv = serializePlacesCsv(useVisits.getState().visits, ref);
    const { places } = parsePlacesCsv(csv, ref, useVisits.getState().visits);
    expect(places[0]!.place.id).toBe("dacha");
    expect(await useVisits.getState().mergeVisits(places)).toEqual({ added: 0, updated: 1 });
    expect(useVisits.getState().visits).toHaveLength(1);
  });

  it("keeps a vowel sign that is a mark, so names differing only by it stay two places", () => {
    const csv = 'lat;lon;country;city;been\n13.7;100.5;"th";"กี";"been"\n13.8;100.6;"th";"กู";"been"\n';
    const { places } = parsePlacesCsv(csv, ref, []);
    expect(new Set(places.map((p) => p.place.id)).size).toBe(2);
  });

  it("restores two pins of one country, on a device with no visits, as two places", async () => {
    await useVisits.getState().addVisit({ place: pin("dacha", "Дача", 55.75, 37.62), favorite: true });
    await useVisits.getState().addVisit({ place: pin("banya", "Баня", 59.93, 30.33), status: "wishlist" });
    const csv = serializePlacesCsv(useVisits.getState().visits, ref);
    useVisits.setState({ visits: [] });
    const { places } = parsePlacesCsv(csv, ref, []);
    expect(new Set(places.map((p) => p.place.id)).size).toBe(2);
    expect(await useVisits.getState().mergeVisits(places)).toEqual({ added: 2, updated: 0 });
    expect(useVisits.getState().visits).toHaveLength(2);
  });
});

// A Latin, Greek or Cyrillic accent is folded away when names are compared; the
// marks of other scripts (Japanese voicing, Thai tones) are not, as they make
// different words.
describe("names that differ only by a Japanese or Thai mark", () => {
  const pin = (id: string, name: string, cc: string, lat: number, lon: number) => ({
    kind: "custom" as const,
    id,
    name,
    countryId: cc,
    lat,
    lon,
  });
  const restoreOnEmptyDevice = async (pins: ReturnType<typeof pin>[]) => {
    for (const p of pins) await useVisits.getState().addVisit({ place: p });
    const csv = serializePlacesCsv(useVisits.getState().visits, ref);
    useVisits.setState({ visits: [] });
    return parsePlacesCsv(csv, ref, []).places;
  };

  // ビーチ (beach) and ピーチ (peach): ビ and ピ carry different voicing marks.
  it("a row for ピーチ 0.5 km from a starred ビーチ pin is a new place, not that pin", async () => {
    await useVisits.getState().addVisit({ place: pin("custom-beach", "ビーチ", "JP", 35.0, 139.0), favorite: true });
    const csv = 'lat;lon;country;city;been\n35.0045;139.0;"jp";"ピーチ";"want"\n';
    const { places } = parsePlacesCsv(csv, ref, useVisits.getState().visits);
    expect(await useVisits.getState().mergeVisits(places)).toEqual({ added: 1, updated: 0 });
    const beach = useVisits.getState().visits.find((v) => v.place.id === "custom-beach")!;
    expect([beach.status, beach.favorite]).toEqual(["visited", true]);
  });

  it("two Japanese pins differing by a voicing mark restore as two places", async () => {
    const places = await restoreOnEmptyDevice([
      pin("custom-beach", "ビーチ", "JP", 35.0, 139.0),
      pin("custom-peach", "ピーチ", "JP", 35.5, 139.5),
    ]);
    expect(new Set(places.map((p) => p.place.id)).size).toBe(2);
  });

  // ป่า (forest) and ป้า (aunt) differ by one tone mark.
  it("two Thai pins differing by a tone mark restore as two places", async () => {
    const places = await restoreOnEmptyDevice([
      pin("custom-forest", "ป่า", "TH", 13.7, 100.5),
      pin("custom-aunt", "ป้า", "TH", 14.7, 101.5),
    ]);
    expect(new Set(places.map((p) => p.place.id)).size).toBe(2);
  });

  it("still folds the accents of Latin, Greek and Cyrillic letters", () => {
    const folded = (name: string) => parsePlacesCsv(`lat;lon;country;city;been\n;;"fr";"${name}";"been"\n`, ref, []).places[0]!.place.id;
    expect(folded("Köln")).toBe(folded("Koln"));
    expect(folded("Αθήνα")).toBe(folded("Αθηνα"));
    expect(folded("Йошкар")).toBe(folded("Иошкар"));
  });
});

describe("a city row next to a same-named place the user marked", () => {
  // The row is at the city's own point, 0.4 km from the station, as another
  // device's export of the city would write it.
  it.each(["station", "airport", "heritage"] as const)("is the city, not the %s of that name", async (kind) => {
    const city = ref.citiesOf("DE").find((c) => c.name === "Aalen")!;
    const place = { kind, id: `${kind}-aalen`, name: "Aalen", countryId: "DE", lat: 48.841009, lon: 10.09627 };
    await useVisits.getState().addVisit({ place, status: "wishlist", favorite: true });
    const csv = `lat;lon;country;city;been;date\n${city.lat};${city.lon};"de";"Aalen";"been";2026-05-01\n`;
    const { places } = parsePlacesCsv(csv, ref, useVisits.getState().visits);
    expect(places[0]!.place).toMatchObject({ kind: "city", id: city.id });
    expect(await useVisits.getState().mergeVisits(places)).toEqual({ added: 1, updated: 0 });
    const marked = useVisits.getState().visits.find((v) => v.place.id === place.id)!;
    // The row's status, star and date (2026-05-01) land on the added city, none on the marked place.
    expect([marked.status, marked.favorite, marked.date]).toEqual(["wishlist", true, null]);
  });

  it("but the station's own export row, at its own coordinate, still finds the station", async () => {
    const place = { kind: "station" as const, id: "station-aalen", name: "Aalen", countryId: "DE", lat: 48.841009, lon: 10.09627 };
    await useVisits.getState().addVisit({ place });
    const csv = serializePlacesCsv(useVisits.getState().visits, ref);
    const { places } = parsePlacesCsv(csv, ref, useVisits.getState().visits);
    expect(places[0]!.place.id).toBe("station-aalen");
  });

  it("and so does its row after a spreadsheet rounded the coordinate to three decimals", async () => {
    const place = { kind: "station" as const, id: "station-aadorf", name: "Aadorf", countryId: "CH", lat: 47.488118, lon: 8.903284 };
    await useVisits.getState().addVisit({ place });
    const csv = 'lat;lon;country;city;been\n47.488;8.903;"ch";"Aadorf";"been"\n'; // 0.03 km from the station
    const { places } = parsePlacesCsv(csv, ref, useVisits.getState().visits);
    expect(places[0]!.place.id).toBe("station-aadorf");
  });

  it("of two pins of one name, the nearer one takes the row", async () => {
    const pin = (id: string, lat: number) => ({ kind: "custom" as const, id, name: "Cabin", countryId: "FR", lat, lon: 6 });
    await useVisits.getState().addVisit({ place: pin("near", 45.001) });
    await useVisits.getState().addVisit({ place: pin("far", 45.0) });
    const { places } = parsePlacesCsv('lat;lon;country;city;been\n45.0006;6;"fr";"Cabin";"been"\n', ref, useVisits.getState().visits);
    expect(places[0]!.place.id).toBe("near");
  });

  // The town Aadorf is in the full gazetteer only, 0.46 km from its station, so a
  // device on the bundled cities cannot tell the town's row from the station's by
  // looking the town up: the row's distance from the station has to.
  it("on a device that lacks the town, the town's row is a place of its own, not the station", async () => {
    const lacksAadorf = new Proxy(ref, {
      get(target, key) {
        if (key === "citiesOf") return (cc: string) => target.citiesOf(cc).filter((c) => c.id !== "2661882");
        const value = Reflect.get(target, key, target);
        return typeof value === "function" ? value.bind(target) : value;
      },
    });
    expect(lacksAadorf.citiesOf("CH").some((c) => c.name === "Aadorf")).toBe(false);
    const station = { kind: "station" as const, id: "tl-36381", name: "Aadorf", countryId: "CH", lat: 47.488118, lon: 8.903284 };
    await useVisits.getState().addVisit({ place: station, status: "wishlist", favorite: true });
    const csv = 'lat;lon;country;city;been;date\n47.492;8.901;"ch";"Aadorf";"been";2026-05-01\n';
    const { places } = parsePlacesCsv(csv, lacksAadorf, useVisits.getState().visits);
    expect(await useVisits.getState().mergeVisits(places)).toEqual({ added: 1, updated: 0 });
    const marked = useVisits.getState().visits.find((v) => v.place.id === station.id)!;
    expect([marked.status, marked.favorite, marked.date]).toEqual(["wishlist", true, null]);
  });

  // A pin imported before the device held the city keeps its row.
  it("but a custom pin of that name within 0.1 km keeps the row, the city nearer or not", async () => {
    const city = ref.citiesOf("DE").find((c) => c.name === "Aalen")!;
    const place = { kind: "custom" as const, id: "csv:DE:aalen", name: "Aalen", countryId: "DE", lat: city.lat + 0.0005, lon: city.lon };
    await useVisits.getState().addVisit({ place });
    const csv = `lat;lon;country;city;been\n${city.lat};${city.lon};"de";"Aalen";"been"\n`;
    const { places } = parsePlacesCsv(csv, ref, useVisits.getState().visits);
    expect(places[0]!.place.id).toBe("csv:DE:aalen");
  });
});

describe("mergeVisits adds a city with its coordinate", () => {
  // The place a row resolves to for a gazetteer city holds no coordinate, and a
  // device whose loaded data lacks that city could not otherwise export it again.
  it("so a device without the city exports it and a re-import updates it", async () => {
    const city = ref.citiesOf("FR")[0]!;
    const csv = `lat;lon;country;city;been\n${city.lat};${city.lon};"fr";"${city.name}";"been"\n`;
    await useVisits.getState().mergeVisits(parsePlacesCsv(csv, ref, useVisits.getState().visits).places);
    expect(useVisits.getState().visits[0]!.place.lat).toBe(city.lat);

    // The same reference data with that one city missing, as on a device on the core set.
    const without = new Proxy(ref, {
      get(target, key) {
        if (key === "cityById") return (id: string) => (id === city.id ? undefined : target.cityById(id));
        if (key === "citiesOf") return (cc: string) => target.citiesOf(cc).filter((c) => c.id !== city.id);
        const value = Reflect.get(target, key, target);
        return typeof value === "function" ? value.bind(target) : value;
      },
    });
    const exported = serializePlacesCsv(useVisits.getState().visits, without);
    expect(exported).toContain(`${city.lat};${city.lon};"fr";"${city.name}"`);
    const again = parsePlacesCsv(exported, without, useVisits.getState().visits);
    expect(await useVisits.getState().mergeVisits(again.places)).toEqual({ added: 0, updated: 1 });
  });
});
