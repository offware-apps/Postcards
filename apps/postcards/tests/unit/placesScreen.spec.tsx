import { describe, it, expect, afterEach, beforeEach } from "vitest";
import { render, screen, act, cleanup } from "@testing-library/react";
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { dirname, join } from "node:path";
import { PlacesScreen } from "../../src/features/visits/PlacesScreen";
import { useVisits } from "../../src/lib/store/useVisits";
import { useTrips } from "../../src/lib/store/useTrips";
import { useStories } from "../../src/lib/store/useStories";
import { useFilters, DEFAULT_FILTERS } from "../../src/lib/store/useFilters";
import { initReferenceDataSync } from "../../src/lib/reference/referenceData";
import type { Visit } from "../../src/lib/schema/models";
import type { Airport, City, HeritageSite, Subdivision } from "../../src/lib/reference/types";

const here = dirname(fileURLToPath(import.meta.url));
const read = (name: string) => JSON.parse(readFileSync(join(here, "..", "..", "public", "reference", name), "utf8"));
const heritage = read("heritage.json") as HeritageSite[];
initReferenceDataSync(
  read("cities-all.json") as City[],
  read("subdivisions.json") as Subdivision[],
  read("airports.json") as Airport[],
  heritage,
);

const site = (category: string) => heritage.find((h) => h.category === category)!;
const visitOf = (h: HeritageSite): Visit => ({
  visitId: `v-${h.id}`,
  place: { kind: "heritage", id: h.id, name: h.name, countryId: h.countryIso2 },
  date: null,
  note: null,
  status: "visited",
  favorite: false,
  addedAt: new Date().toISOString(),
});

beforeEach(() => {
  localStorage.clear();
  useFilters.setState({ ...DEFAULT_FILTERS });
});
afterEach(() => {
  cleanup();
  useVisits.setState({ visits: [] });
});

describe("PlacesScreen monument category", () => {
  it("narrows your list as soon as it changes, with a chip to clear it", () => {
    const cultural = site("cultural");
    const natural = site("natural");
    useVisits.setState({ visits: [visitOf(cultural), visitOf(natural)] });
    render(<PlacesScreen />);
    expect(document.body.textContent).toContain(cultural.name);
    act(() => useFilters.getState().set({ category: "natural" }));
    expect(document.body.textContent).not.toContain(cultural.name);
    expect(document.body.textContent).toContain(natural.name);
    act(() => screen.getByRole("button", { name: "Remove Natural filter" }).click());
    expect(useFilters.getState().category).toBe("");
    expect(document.body.textContent).toContain(cultural.name);
  });
});

const cityVisit = (): Visit => ({
  visitId: "v-paris",
  place: { kind: "city", id: "2988507", name: "Paris", countryId: "FR" },
  date: "2024-05-01",
  note: null,
  status: "visited",
  favorite: false,
  addedAt: new Date().toISOString(),
});

describe("PlacesScreen filters on a world browse", () => {
  it("offers and counts only what the browse acts on", () => {
    localStorage.setItem("postcards-places-kind", "cities");
    useVisits.setState({ visits: [cityVisit()] });
    act(() => useFilters.getState().set({ hasPhoto: true, sort: "az" }));
    render(<PlacesScreen />);
    // Neither dimension narrows or orders the gazetteer, so neither adds to the badge
    // nor shows a chip: the one chip, and the one count, is the Cities kind.
    const open = screen.getByRole("button", { name: /^Filter · 1 / });
    expect(
      screen.getAllByRole("button", { name: /Remove .* filter/ }).map((b) => b.getAttribute("aria-label")),
    ).toEqual(["Remove Cities filter"]);
    act(() => open.click());
    const panel = screen.getByRole("dialog");
    expect(panel.textContent).not.toContain("Has photo");
    expect(panel.textContent).not.toContain("Sort");
    expect(panel.textContent).not.toContain("Date");
    expect(panel.textContent).toContain("People");
  });

  it("offers them on your saved places", () => {
    localStorage.setItem("postcards-places-kind", "all");
    useVisits.setState({ visits: [cityVisit()] });
    render(<PlacesScreen />);
    act(() => screen.getByRole("button", { name: "Filter" }).click());
    const panel = screen.getByRole("dialog");
    expect(panel.textContent).toContain("Has photo");
    expect(panel.textContent).toContain("Sort");
    expect(panel.textContent).toContain("Date");
  });
});

describe("PlacesScreen backup reminder", () => {
  const never = /You haven't backed up yet/;
  // The nudge waits for the startup read of all three stores: it has landed.
  beforeEach(() => {
    useVisits.setState({ loaded: true });
    useTrips.setState({ loaded: true });
    useStories.setState({ loaded: true });
  });

  it("heads Places once there is data and no backup, and Later snoozes it", () => {
    useVisits.setState({ visits: [visitOf(site("cultural"))] });
    render(<PlacesScreen />);
    expect(screen.getByText(never)).toBeTruthy();
    act(() => screen.getByRole("button", { name: "Later" }).click());
    expect(screen.queryByText(never)).toBeNull();
    // Snoozed for the week everywhere, Settings included (lib/backupReminder).
    cleanup();
    render(<PlacesScreen />);
    expect(screen.queryByText(never)).toBeNull();
  });

  it("stays away with nothing to lose or a recent backup", () => {
    render(<PlacesScreen />);
    expect(screen.queryByRole("button", { name: "Back up now" })).toBeNull();
    cleanup();
    localStorage.setItem("postcards-last-backup", String(Date.now()));
    useVisits.setState({ visits: [visitOf(site("cultural"))] });
    render(<PlacesScreen />);
    expect(screen.queryByRole("button", { name: "Back up now" })).toBeNull();
  });
});
