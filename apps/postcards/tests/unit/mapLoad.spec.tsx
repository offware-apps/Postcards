import fs from "node:fs";
import path from "node:path";
import { describe, it, expect, vi, beforeEach } from "vitest";
import { render, act } from "@testing-library/react";

// Minimal MapLibre fake: records calls, lets the test fire "load" by hand.
const { FakeMap, maps, popupEls } = vi.hoisted(() => {
  const maps: any[] = [];
  const popupEls: HTMLElement[] = [];
class FakeMap {
  handlers: Record<string, ((e?: unknown) => void)[]> = {};
  calls: [string, ...unknown[]][] = [];
  sources: Record<string, unknown> = {};
  constructor(public opts: { style: { layers: { id: string }[] } }) {
    maps.push(this);
  }
  on(ev: string, a: unknown, b?: unknown) {
    const fn = (typeof a === "function" ? a : b) as (e?: unknown) => void;
    (this.handlers[ev] ??= []).push(fn);
    return this;
  }
  fire(ev: string) {
    for (const h of this.handlers[ev] ?? []) h({});
  }
  addControl() {}
  getLayer(id: string) {
    return this.opts.style.layers.some((l) => l.id === id) || id in this.sources || true;
  }
  setLayoutProperty(...a: unknown[]) { this.calls.push(["setLayoutProperty", ...a]); }
  setPaintProperty(...a: unknown[]) { this.calls.push(["setPaintProperty", ...a]); }
  setFilter(...a: unknown[]) { this.calls.push(["setFilter", ...a]); }
  setLayerZoomRange() {}
  setProjection(...a: unknown[]) { this.calls.push(["setProjection", ...a]); }
  getSource(id: string) { return { setData: (d: unknown) => this.calls.push(["setData", id, d]), setTiles() {} }; }
  addSource(id: string, s: unknown) { this.sources[id] = s; this.calls.push(["addSource", id, s]); }
  addLayer() {}
  moveLayer() {}
  getBounds() { return { getWest: () => -10, getEast: () => 10, getSouth: () => -10, getNorth: () => 10 }; }
  getZoom() { return 2; }
  getCenter() { return { lng: 0, lat: 0 }; }
  hasImage() { return true; }
  addImage() {}
  setMissingStyleImageResolver() {}
  listImages() { return []; }
  triggerRepaint() {}
  remove() {}
  resize() {}
  getContainer() { return { clientHeight: 600, parentElement: null }; }
  getCanvas() { return { style: {} }; }
  queryRenderedFeatures() { return []; }
  fitBounds() {}
  easeTo() {}
  project() { return { x: 0, y: 0 }; }
  areTilesLoaded() { return true; }
}
  return { FakeMap, maps, popupEls };
});
type FakeMap = InstanceType<typeof FakeMap>;
vi.mock("maplibre-gl", () => {
  class Ctl {}
  const lib = {
    Map: FakeMap,
    NavigationControl: Ctl,
    GeolocateControl: Ctl,
    AttributionControl: Ctl,
    // A chainable popup: the place card builds one on every open.
    Popup: class {
      setLngLat() { return this; }
      setDOMContent(el: HTMLElement) { popupEls.push(el); return this; }
      addTo() { return this; }
      on() { return this; }
      remove() {}
    },
    LngLat: class {},
    addProtocol() {},
    setWorkerUrl() {},
  };
  return { default: lib, ...lib };
});

import { MapView } from "../../src/features/map/MapView";
import { useSettings } from "../../src/lib/store/useSettings";
import { RouteMap } from "../../src/features/travel/RouteMap";
import type { MyPlace } from "../../src/features/travel/myPlaces";
import type { PlaceRef, Visit } from "../../src/lib/schema/models";
import { StateToggles } from "../../src/features/visits/StateToggles";
import { useVisits } from "../../src/lib/store/useVisits";
import { useToast } from "../../src/lib/store/useToast";
import { getReferenceData, setStationData } from "../../src/lib/reference/referenceData";

beforeEach(() => {
  maps.length = 0;
  popupEls.length = 0;
  useVisits.setState({ loaded: true }); // the card and the rows are inert until the visits load
  globalThis.fetch = vi.fn(() => Promise.reject(new Error("offline"))) as unknown as typeof fetch;
  (globalThis as unknown as { ResizeObserver: unknown }).ResizeObserver = class {
    observe() {}
    disconnect() {}
  };
});

describe("props that change before the map's load event", () => {
  it("MapView applies the latest mode, theme and projection at load", async () => {
    const { rerender } = render(<MapView basemap="osm" mode="all" dark={false} globe={false} />);
    await act(async () => {}); // resolveStyle (sync for osm) → map constructed
    const map = maps[0]! as FakeMap;
    // Airports mode, dark theme and the globe picked before the map finished loading.
    rerender(<MapView basemap="osm" mode="airports" dark={true} globe={true} />);
    await act(async () => map.fire("load"));
    const last = (layer: string, prop: string, kind = "setLayoutProperty") =>
      map.calls.filter((c) => c[0] === kind && c[1] === layer && c[2] === prop).at(-1)?.[3];
    expect(last("poi-monuments", "visibility")).toBe("none");
    expect(last("osm", "raster-brightness-max", "setPaintProperty")).toBe(0.6);
    expect(map.calls.filter((c) => c[0] === "setProjection").at(-1)?.[1]).toEqual({ type: "globe" });
  });

  it("RouteMap draws the stops picked before load", async () => {
    const pool = [
      { key: "city:2988507", place: { kind: "city", id: "2988507", name: "Paris", countryId: "FR" }, name: "Paris", countryId: "FR", lon: 2.35, lat: 48.85 },
      { key: "city:1850147", place: { kind: "city", id: "1850147", name: "Tokyo", countryId: "JP" }, name: "Tokyo", countryId: "JP", lon: 139.69, lat: 35.69 },
    ] as unknown as MyPlace[];
    const props = { pool, mode: "flight" as const, addedKeys: new Set<string>(), onPick: () => {} };
    const { rerender } = render(<RouteMap {...props} stops={[]} />);
    const map = maps[0]! as FakeMap;
    // A keyboard user picks two places from the list before the canvas fired load.
    rerender(<RouteMap {...props} stops={[pool[0]!.place, pool[1]!.place]} />);
    await act(async () => map.fire("load"));
    const pins = map.calls.find((c) => c[0] === "addSource" && c[1] === "pins")?.[2] as {
      data: { features: { properties: { added: boolean } }[] };
    };
    const arcs = map.calls.find((c) => c[0] === "addSource" && c[1] === "arcs")?.[2] as { data: { features: unknown[] } };
    expect(pins.data.features.map((f) => f.properties.added)).toEqual([true, true]);
    expect(arcs.data.features.length).toBe(1);
  });
});

describe("the map's place card photo", () => {
  const kyoto = { kind: "city", id: "1857910", name: "Kyoto", countryId: "JP" } as const;
  async function openCard(): Promise<string[]> {
    const { rerender } = render(<MapView basemap="osm" mode="all" dark={false} />);
    await act(async () => {});
    const map = maps[0]! as FakeMap;
    await act(async () => map.fire("load"));
    const popup = { name: "Kyoto", sub: "Japan", place: kyoto, hasPage: true, showImage: true };
    rerender(<MapView basemap="osm" mode="all" dark={false} focus={{ lon: 135.75, lat: 35.01, key: 1, popup }} />);
    // The photo loader imports the guides module first: give it time to fetch.
    await act(async () => {
      await new Promise((r) => setTimeout(r, 200));
    });
    const fetchMock = globalThis.fetch as unknown as { mock: { calls: unknown[][] } };
    return fetchMock.mock.calls.map((c) => String(c[0]));
  }

  it("never asks Wikipedia while guides are off, even on the online map", async () => {
    useSettings.setState({ autoLoadGuides: false, offlineMode: false });
    expect((await openCard()).filter((u) => u.includes("wikipedia.org"))).toEqual([]);
  });

  it("loads once guides are on", async () => {
    useSettings.setState({ autoLoadGuides: true, offlineMode: false });
    await openCard();
    // Under a loaded suite the guides module can take longer than the card's wait.
    const fetchMock = globalThis.fetch as unknown as { mock: { calls: unknown[][] } };
    await vi.waitFor(
      () => expect(fetchMock.mock.calls.some((c) => String(c[0]).includes("wikipedia.org"))).toBe(true),
      { timeout: 5000 },
    );
  });
});

describe("late reference data", () => {
  it("draws a logged station once the stations land after the map loaded", async () => {
    const lyon = { kind: "station", id: "tl-4676", name: "Lyon Part-Dieu", countryId: "FR" } as const;
    useVisits.setState({
      visits: [
        {
          visitId: "v1",
          place: lyon,
          date: null,
          note: null,
          status: "visited",
          favorite: false,
          addedAt: new Date().toISOString(),
        },
      ],
    });
    render(<MapView basemap="osm" mode="all" dark={false} />);
    await act(async () => {});
    const map = maps[0]! as FakeMap;
    await act(async () => map.fire("load"));
    const drawn = () =>
      (map.calls.filter((c) => c[0] === "setData" && c[1] === "stations").at(-1)?.[2] as
        | { features: unknown[] }
        | undefined)?.features.length ?? 0;
    expect(drawn()).toBe(0);
    await act(async () =>
      setStationData([{ id: lyon.id, name: lyon.name, countryIso2: "FR", subdivisionId: null, lat: 45.76, lon: 4.86 }]),
    );
    expect(drawn()).toBe(1);
  });
});

describe("visited flags at low zoom", () => {
  const visitedCity = (query: string, countryIso2: string) => {
    const found = getReferenceData().searchCities(query).find((x) => x.countryIso2 === countryIso2)!;
    return {
      visitId: `v-${found.id}`,
      place: { kind: "city" as const, id: found.id, name: found.name, countryId: countryIso2 },
      date: null,
      note: null,
      status: "visited" as const,
      favorite: false,
      addedAt: new Date().toISOString(),
    };
  };
  const citiesSetData = (map: FakeMap) =>
    map.calls.filter((c) => c[0] === "setData" && c[1] === "cities");
  const lastCities = (map: FakeMap) =>
    (citiesSetData(map).at(-1)?.[2] as { features: { properties: { name: string } }[] }).features;
  // The names of the flags the map's "cities" source was last given at `zoom`.
  async function drawnAt(zoom: number, optimizeMarkers: boolean, places: [string, string][]) {
    useVisits.setState({ visits: places.map(([query, iso2]) => visitedCity(query, iso2)) });
    render(<MapView basemap="osm" mode="all" dark={false} optimizeMarkers={optimizeMarkers} />);
    await act(async () => {});
    const map = maps[0]! as FakeMap;
    map.getZoom = () => zoom;
    await act(async () => map.fire("load"));
    return lastCities(map).map((f) => f.properties.name).sort();
  }

  it("draws every visited city at world zoom while 'Show one city per area' is off", async () => {
    // Paris, Lyon and Marseille sit within one marker of each other at zoom 0.
    const shown = await drawnAt(0, false, [["Paris", "FR"], ["Lyon", "FR"], ["Marseille", "FR"]]);
    expect(shown).toEqual(["Lyon", "Marseille", "Paris"]);
  });

  it("draws two cities of one country that nearly overlap while 'Show one city per area' is off", async () => {
    // Brussels and Antwerp (the gazetteer spells it Antwerpen) are about 13 px
    // apart at zoom 4.
    const shown = await drawnAt(4, false, [["Brussels", "BE"], ["Antwerp", "BE"]]);
    expect(shown).toEqual(["Antwerpen", "Brussels"]);
  });

  it("still stacks a country's overlapping flags into one while 'Show one city per area' is on", async () => {
    const shown = await drawnAt(4, true, [["Brussels", "BE"], ["Antwerp", "BE"]]);
    expect(shown).toHaveLength(1);
  });

  it("redraws the flags when 'Show one city per area' is switched after the map loaded", async () => {
    useVisits.setState({ visits: [visitedCity("Brussels", "BE"), visitedCity("Antwerp", "BE")] });
    // One date filter object throughout: MapView's default is a new object on
    // every render, and a changed filter rebuilds every source on its own.
    const dateFilter = { mode: "all" } as const;
    const view = (optimizeMarkers: boolean) => (
      <MapView basemap="osm" mode="all" dark={false} dateFilter={dateFilter} optimizeMarkers={optimizeMarkers} />
    );
    const { rerender } = render(view(false));
    await act(async () => {});
    const map = maps[0]! as FakeMap;
    map.getZoom = () => 4;
    await act(async () => map.fire("load"));
    const citiesDrawn = () => lastCities(map).length;
    expect(citiesDrawn()).toBe(2);
    rerender(view(true));
    await act(async () => {});
    expect(citiesDrawn()).toBe(1);
    rerender(view(false));
    await act(async () => {});
    expect(citiesDrawn()).toBe(2);
  });

  // A zoom step from 4 to 5 moves the stacking distance, so only the setting that
  // stacks has to rebuild the visited source.
  it.each([
    [false, 0],
    [true, 1],
  ])("with 'Show one city per area' %s, a zoom step rebuilds the flags %i time(s)", async (optimizeMarkers, rebuilds) => {
    const dateFilter = { mode: "all" } as const;
    useVisits.setState({ visits: [visitedCity("Brussels", "BE"), visitedCity("Antwerp", "BE")] });
    render(
      <MapView basemap="osm" mode="all" dark={false} dateFilter={dateFilter} optimizeMarkers={optimizeMarkers} />,
    );
    await act(async () => {});
    const map = maps[0]! as FakeMap;
    map.getZoom = () => 4;
    await act(async () => map.fire("load"));
    const before = citiesSetData(map).length;
    map.getZoom = () => 5;
    await act(async () => map.fire("moveend"));
    expect(citiesSetData(map).length - before).toBe(rebuilds);
  });
});

describe("browse markers at the 'Most markers on screen' cap", () => {
  const readReference = (name: string) =>
    JSON.parse(fs.readFileSync(path.resolve(__dirname, "../../public/reference", name), "utf8"));
  const western = [-12, 40, 16, 52] as const; // west, south, east, north
  const italy = [6, 36, 19, 47.5] as const;

  // The ids and names a source was last given, for `mode` over `box` at `maxMarkers`.
  async function sourceAt(
    source: string,
    mode: "all" | "airports" | "monuments",
    box: readonly [number, number, number, number],
    maxMarkers: number,
  ) {
    useVisits.setState({ visits: [] });
    render(<MapView basemap="osm" mode={mode} dark={false} maxMarkers={maxMarkers} />);
    await act(async () => {});
    const map = maps[0]! as FakeMap;
    const [west, south, east, north] = box;
    map.getBounds = () =>
      ({ getWest: () => west, getSouth: () => south, getEast: () => east, getNorth: () => north }) as never;
    map.getZoom = () => 5;
    await act(async () => map.fire("load"));
    const last = map.calls.filter((c) => c[0] === "setData" && c[1] === source).at(-1)?.[2] as {
      features: { properties: { id: string; name: string } }[];
    };
    return last.features.map((f) => f.properties);
  }

  beforeEach(() => {
    // The late-arriving airports and heritage sites, as initReferenceData installs
    // them; the ReferenceData interface does not expose the method.
    const installExtras = getReferenceData() as unknown as {
      setExtras(airports: unknown[], heritage: unknown[], languages: object, articleNames: object): void;
    };
    installExtras.setExtras(readReference("airports.json"), readReference("heritage.json"), {}, {});
  });

  // The airports and monuments are taken in file order, not by size, so a cap
  // of 25 drops Paris CDG, Rome and Florence from these views; 50 keeps them.
  it("draws Paris CDG in Airports mode at the default cap", async () => {
    const airports = await sourceAt("airports-all", "airports", western, useSettings.getState().maxMarkers);
    expect(airports.map((a) => a.id)).toContain("CDG");
  });

  it("draws Rome and Florence in Monuments mode at the default cap", async () => {
    const sites = await sourceAt("monuments", "monuments", italy, useSettings.getState().maxMarkers);
    const has = (start: string) => sites.some((s) => s.name.startsWith(start));
    expect(has("Historic Centre of Rome")).toBe(true);
    expect(has("Historic Centre of Florence")).toBe(true);
  });

  it.each([
    [200, 50],
    [100, 25],
  ])("with a cap of %i, draws %i white city dots, a quarter of the cap", async (cap, dots) => {
    expect(await sourceAt("cities-inview", "all", western, cap)).toHaveLength(dots);
  });

  it("draws every city in view at Unlimited", async () => {
    const unlimited = await sourceAt("cities-inview", "all", western, Infinity);
    // More than the 400 choice below it, so a finite cap standing in for Unlimited shows.
    expect(unlimited.length).toBeGreaterThan(400);
  });
});

describe("the map's place card undo", () => {
  const paris = { kind: "city", id: "2988507", name: "Paris", countryId: "FR", lat: 48.85, lon: 2.35 } as const;
  const visit = {
    visitId: "v-paris",
    place: paris,
    status: "visited" as const,
    favorite: true,
    date: "2020-05-01",
    note: "Rain on the Seine",
    photos: [{ src: "data:image/png;base64,AAAA", caption: "Louvre" }],
    folder: "Europe 2020",
    addedAt: "2020-05-02T00:00:00.000Z",
    updatedAt: "2020-05-02T00:00:00.000Z",
  };
  const stored = () => useVisits.getState().visits.find((v) => v.visitId === "v-paris");

  // The place the map click builds for Paris: no coordinates.
  const parisCardPlace = { kind: "city", id: "2988507", name: "Paris", countryId: "FR" } as const;

  // A list row (StateToggles) beside the card, as the map screen renders it.
  const rowFor = (place: PlaceRef) => {
    const row = render(<StateToggles place={place} />);
    return (name: "been" | "want") => row.container.querySelector<HTMLButtonElement>(`button.state.${name}`)!;
  };

  /** Opens a card for `place` over `seed` (Paris's visit above by default, null for an empty store); `wish` is the first mini button, the ⚑ one. */
  async function openCard(seed: Visit | null = visit, place: PlaceRef = parisCardPlace) {
    useVisits.setState({ visits: seed ? [seed] : [] });
    const { rerender } = render(<MapView basemap="osm" mode="all" dark={false} />);
    await act(async () => {});
    const map = maps[0]! as FakeMap;
    await act(async () => map.fire("load"));
    const popup = { name: "Paris", sub: "France", place, hasPage: true, showImage: false };
    rerender(<MapView basemap="osm" mode="all" dark={false} focus={{ lon: 2.35, lat: 48.85, key: 1, popup }} />);
    await act(async () => {});
    const card = popupEls.at(-1)!;
    return {
      body: card.querySelector<HTMLButtonElement>(".map-popup-main")!,
      wish: card.querySelector<HTMLButtonElement>("button.mini-btn")!,
    };
  }

  // A custom pin, and the place a map tap builds for it: no coordinates, no population.
  const pin = { kind: "custom", id: "custom-hut", name: "Hut", countryId: "FR", lat: 45.9, lon: 6.8, population: 120 } as const;
  const pinCardPlace = { kind: "custom", id: "custom-hut", name: "Hut", countryId: "FR" } as const;
  const hut = () => useVisits.getState().visits.find((v) => v.place.id === pin.id);

  it("marking a wishlisted custom pin visited keeps its coordinates and population", async () => {
    const wished: Visit = { ...visit, visitId: "v-hut", place: pin, status: "wishlist", date: null, photos: [] };
    const { body } = await openCard(wished, pinCardPlace);
    await act(async () => body.click());
    expect(hut()).toMatchObject({ status: "visited", place: { lat: 45.9, lon: 6.8, population: 120 } });
  });

  it("marking a wishlisted place visited keeps its folder", async () => {
    const wished: Visit = { ...visit, status: "wishlist", date: null, photos: [] };
    const { body } = await openCard(wished);
    await act(async () => body.click());
    expect(stored()).toMatchObject({ status: "visited", folder: "Europe 2020" });
  });

  it("removing a visited custom pin, then ⚑ and a re-mark, keeps its coordinates and population", async () => {
    const { body, wish } = await openCard({ ...visit, visitId: "v-hut", place: pin }, pinCardPlace);
    await act(async () => body.click());
    await act(async () => wish.click()); // wishlist record built from the removed record's place
    expect(hut()).toMatchObject({ status: "wishlist", place: { lat: 45.9, lon: 6.8, population: 120 } });
    await act(async () => body.click()); // wishlist to visited through addVisit, not a restore
    expect(hut()).toMatchObject({ status: "visited", place: { lat: 45.9, lon: 6.8, population: 120 } });
  });

  it("a list row marking the place between the two taps leaves one record", async () => {
    const { body } = await openCard();
    const row = rowFor(parisCardPlace); // the map list's row
    await act(async () => body.click()); // card: remove Paris
    await act(async () => row("been").click()); // row ✓: marks Paris visited again
    await act(async () => body.click()); // card still reads "Tap to mark visited"
    expect(useVisits.getState().visits.filter((v) => v.place.id === paris.id)).toHaveLength(1);
    expect(stored()).toBeUndefined(); // v-paris, the removed snapshot, was not put back beside the row's record
  });

  it("a card tap after a list row removed the place writes nothing", async () => {
    const { body } = await openCard();
    const row = rowFor(parisCardPlace);
    await act(async () => row("been").click()); // row ✓: removes Paris
    await act(async () => body.click()); // the card still reads "tap to undo"
    expect(useVisits.getState().visits).toHaveLength(0);
  });

  it("the row's toast Undo after that card tap leaves one record", async () => {
    const { body } = await openCard();
    const row = rowFor(parisCardPlace);
    await act(async () => row("been").click());
    await act(async () => body.click());
    await act(async () => useToast.getState().toast!.undo!()); // tap Undo on the row's "removed" toast
    expect(useVisits.getState().visits.filter((v) => v.place.id === paris.id)).toHaveLength(1);
    expect(stored()).toBeDefined(); // the removed record itself, not a fresh one
  });

  it("a toast Undo after the place was marked again puts the removed record back whole, and only it", async () => {
    useVisits.setState({ visits: [visit] });
    const row = rowFor(paris);
    await act(async () => row("been").click()); // removes v-paris; the toast's Undo restores it
    await act(async () => row("been").click()); // marks Paris again: a new record, not v-paris
    await act(async () => useToast.getState().toast!.undo!()); // adding is silent, so this is still the first click's "removed" toast
    expect(useVisits.getState().visits.filter((v) => v.place.id === paris.id)).toHaveLength(1);
    expect(stored()).toMatchObject({
      favorite: true,
      date: "2020-05-01",
      note: "Rain on the Seine",
      photos: visit.photos,
      folder: "Europe 2020",
    });
  });

  it("⚑ after a list row wishlisted the place keeps it on the wishlist", async () => {
    const { wish } = await openCard(null); // the card offers "Want to go"
    const row = rowFor(parisCardPlace);
    await act(async () => row("want").click()); // row ⚑: wishlists Paris
    await act(async () => wish.click()); // card ⚑, still read as "Want to go"
    expect(useVisits.getState().visits.map((v) => v.status)).toEqual(["wishlist"]);
    expect(wish.textContent).toBe("⚑ Wishlisted · tap to remove");
  });

  it("⚑ after a list row marked the place visited again never reads Wishlisted", async () => {
    const { body, wish } = await openCard();
    const row = rowFor(parisCardPlace);
    await act(async () => body.click()); // card: removes Paris
    await act(async () => row("been").click()); // row ✓: visited again
    await act(async () => wish.click()); // card ⚑: a no-op on a visited place
    expect(useVisits.getState().visits.map((v) => v.status)).toEqual(["visited"]);
    expect(wish.textContent).not.toBe("⚑ Wishlisted · tap to remove");
  });

  it("a tap after the row removed then wishlisted the place leaves the wishlist alone", async () => {
    const { body, wish } = await openCard(); // card open on visited Paris
    const row = rowFor(parisCardPlace);
    await act(async () => row("been").click()); // row ✓: removes Paris
    await act(async () => row("want").click()); // row ⚑: wishlists Paris
    await act(async () => body.click()); // card: writes nothing, flips to "Tap to mark visited"
    await act(async () => wish.click()); // card ⚑, still read as "Want to go"
    expect(useVisits.getState().visits.filter((v) => v.place.id === paris.id).map((v) => v.status)).toEqual(["wishlist"]);
  });

  it("a card tap after a list row removed a wishlisted custom pin re-adds it with its coordinates", async () => {
    const wished: Visit = { ...visit, visitId: "v-hut", place: pin, status: "wishlist", date: null, photos: [] };
    const { body } = await openCard(wished, pinCardPlace); // opened on the wishlisted pin
    const row = rowFor(pin);
    await act(async () => row("want").click()); // row ⚑: removes it
    expect(hut()).toBeUndefined();
    await act(async () => body.click()); // card: "Tap to mark visited"
    expect(hut()).toMatchObject({ status: "visited", place: { lat: 45.9, lon: 6.8, population: 120 } });
  });

  it("wishing after the removal keeps one record, not a restored duplicate", async () => {
    // Guards `removed = undefined` in the ⚑ handler: without it the last tap restores beside the wishlist record.
    const { body, wish } = await openCard();
    await act(async () => body.click());
    await act(async () => wish.click());
    await act(async () => body.click());
    expect(useVisits.getState().visits.filter((v) => v.place.id === paris.id)).toHaveLength(1);
  });

  it("a second tap puts back the record the first tap removed, every field", async () => {
    const { body } = await openCard();

    await act(async () => body.click());
    expect(stored()).toBeUndefined();
    await act(async () => body.click());

    expect(stored()).toMatchObject({
      status: "visited",
      favorite: true,
      date: "2020-05-01",
      note: "Rain on the Seine",
      photos: visit.photos,
      folder: "Europe 2020",
      addedAt: visit.addedAt,
      place: paris,
    });
    // Newer than the removal, so the restore wins over its tombstone on sync.
    expect(stored()!.updatedAt! > visit.updatedAt).toBe(true);
  });
});
