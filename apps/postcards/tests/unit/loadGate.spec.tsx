import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import { render, screen, fireEvent, cleanup, act } from "@testing-library/react";

// The place card opens on a maplibre popup: capture the card it is given.
const popupCards: HTMLElement[] = [];
vi.mock("maplibre-gl", () => {
  const lib = {
    Popup: class {
      setLngLat() { return this; }
      setDOMContent(el: HTMLElement) { popupCards.push(el); return this; }
      addTo() { return this; }
      on() { return this; } // the card is never closed here
      remove() {}
    },
    addProtocol() {},
    setWorkerUrl() {},
  };
  return { default: lib, ...lib };
});

import { openPlacePopup } from "../../src/features/map/MapView";
import { StateToggles } from "../../src/features/visits/StateToggles";
import { PlaceSearch } from "../../src/features/visits/PlaceSearch";
import { AddPlaceForm } from "../../src/features/visits/AddPlaceForm";
import { Backup } from "../../src/features/backup/Backup";
import { findByPlace, useVisits } from "../../src/lib/store/useVisits";
import { useTrips } from "../../src/lib/store/useTrips";
import { useStories } from "../../src/lib/store/useStories";
import type { PlaceRef } from "../../src/lib/schema/models";

// Until the startup read has loaded the visits (`loaded`), no screen lets a
// visit be written: the read joins and writes back what it read, and only then
// shows it. Each entry point that writes without a record shown first is
// inert before, and works after.

const paris: PlaceRef = { kind: "city", id: "2988507", name: "Paris", countryId: "FR" };
const setLoaded = (loaded: boolean) =>
  act(() => {
    useVisits.setState({ loaded });
    useTrips.setState({ loaded });
    useStories.setState({ loaded });
  });
const parisStatus = () => findByPlace(useVisits.getState().visits, paris)?.status;

beforeEach(() => {
  useVisits.setState({ visits: [], loaded: false });
  useTrips.setState({ trips: [], loaded: false });
  useStories.setState({ stories: [], loaded: false });
});
afterEach(cleanup);

describe("before the startup read has loaded the visits", () => {
  it("the ✓ ⚑ toggles are not shown, then mark the place once loaded", () => {
    render(<StateToggles place={paris} />);
    expect(screen.queryAllByRole("button")).toEqual([]);
    setLoaded(true);
    fireEvent.click(screen.getByRole("button", { name: "Mark Paris visited" }));
    expect(parisStatus()).toBe("visited");
  });

  it("the map card is disabled with the app's loading text, then marks the place once loaded", () => {
    popupCards.length = 0;
    const map = { getContainer: () => ({ parentElement: null }) };
    openPlacePopup(map as never, [2.35, 48.85], { name: "Paris", sub: "", place: paris, hasPage: false });
    const card = popupCards[0]!.querySelector<HTMLButtonElement>(".map-popup-main")!;
    const state = () => [card.disabled, card.querySelector("em")!.textContent];
    expect(state()).toEqual([true, "Loading…"]);
    card.click();
    expect(parisStatus()).toBeUndefined();

    setLoaded(true); // the card repaints with the place's state
    expect(state()).toEqual([false, "Tap to mark visited"]);
    card.click();
    expect(parisStatus()).toBe("visited");
  });

  it("a search result's ＋ chip and Shift+Enter log nothing, then log the place once loaded", () => {
    const { container } = render(<PlaceSearch />);
    const search = screen.getByRole("combobox");
    fireEvent.change(search, { target: { value: "Paris" } });
    const chip = () => container.querySelector<HTMLButtonElement>(".result-add")!;
    expect(chip().disabled).toBe(true);
    fireEvent.keyDown(search, { key: "Enter", shiftKey: true });
    expect(useVisits.getState().visits).toEqual([]);

    setLoaded(true);
    expect(chip().disabled).toBe(false);
    fireEvent.keyDown(search, { key: "Enter", shiftKey: true });
    expect(useVisits.getState().visits).toHaveLength(1);
  });

  it("the add-a-place form cannot save, then saves once loaded", () => {
    render(<AddPlaceForm initialName="Home" initialCountry="FR" onDone={() => {}} />);
    const save = () => screen.getByRole("button", { name: "Add place" });
    expect(save()).toHaveProperty("disabled", true);
    setLoaded(true);
    expect(save()).toHaveProperty("disabled", false);
  });

  it("Backup's Import and Erase are disabled, then enabled once loaded", () => {
    // Backup offers Reset only while something is stored: here the trips store
    // has landed with a trip, the visits store not yet.
    useTrips.setState({
      trips: [{ tripId: "t1", from: paris, to: paris, mode: "train", date: null, carrier: null, note: null, addedAt: "2020-01-01T00:00:00.000Z" }],
    });
    render(<Backup />);
    fireEvent.click(screen.getByRole("button", { name: "Reset all data" }));
    fireEvent.change(screen.getByRole("textbox", { name: /Type RESET/ }), { target: { value: "RESET" } });
    const both = () =>
      [screen.getByRole("button", { name: "Import…" }), screen.getByRole("button", { name: "Erase everything" })].map(
        (b) => (b as HTMLButtonElement).disabled,
      );
    expect(both()).toEqual([true, true]);
    setLoaded(true);
    expect(both()).toEqual([false, false]);
  });
});
