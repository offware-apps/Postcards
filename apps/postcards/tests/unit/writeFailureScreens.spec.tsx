import { it, expect, vi, beforeEach, afterEach } from "vitest";
vi.mock("idb", () => import("./fakeIdb"));
import { render, screen, fireEvent, cleanup, act } from "@testing-library/react";
import { clearDatabases, databases, refuseWrites, restoreWrites } from "./fakeIdb";
import { CityScreen } from "../../src/features/city/CityScreen";
import { StoryComposer } from "../../src/features/journal/StoryComposer";
import { TripComposer } from "../../src/features/travel/TripComposer";
import { TravelScreen } from "../../src/features/travel/TravelScreen";
import { AddPlaceForm } from "../../src/features/visits/AddPlaceForm";
import { PhotoGallery } from "../../src/features/visits/PhotoGallery";
import { useStories } from "../../src/lib/store/useStories";
import { useTrips } from "../../src/lib/store/useTrips";
import { useVisits } from "../../src/lib/store/useVisits";
import { useToast } from "../../src/lib/store/useToast";
import { useSettings } from "../../src/lib/store/useSettings";
import { en } from "../../src/lib/i18n/en";
import type { Trip } from "../../src/lib/schema/models";

// A save the device refuses must leave the screen where it was, with what was
// typed, and leave the store's toast up rather than a success toast over it.

(globalThis as { indexedDB?: unknown }).indexedDB = {};
Element.prototype.scrollIntoView = () => {};
const SH = { kind: "city", id: "1796236", name: "Shanghai", countryId: "CN" } as const;
const MO = { kind: "city", id: "524901", name: "Moscow", countryId: "RU" } as const;
const PNG =
  "data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAAC0lEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==";
const DRAFT_KEY = "postcards-journal-draft";

/** Let the store writes a click fired settle. */
const settle = () => act(() => new Promise((r) => setTimeout(r, 20)));
const initial = {
  visits: useVisits.getState(),
  trips: useTrips.getState(),
  stories: useStories.getState(),
};

beforeEach(async () => {
  clearDatabases();
  localStorage.clear();
  useSettings.setState({ locale: "en" });
  await useVisits.getState().load(); // opens the database, so its object stores exist
  useStories.setState({ stories: [], loaded: true });
  useTrips.setState({ trips: [], loaded: true });
  useToast.setState({ toast: null });
});

afterEach(() => {
  cleanup();
  restoreWrites();
  useVisits.setState(initial.visits, true);
  useTrips.setState(initial.trips, true);
  useStories.setState(initial.stories, true);
});

it("a postcard the device refuses keeps the composer open with its draft", async () => {
  refuseWrites("stories");
  const onClose = vi.fn();
  render(<StoryComposer storyId={null} onClose={onClose} />);
  fireEvent.change(screen.getByLabelText("Title (optional)"), { target: { value: "Lyon" } });
  fireEvent.change(document.getElementById("story-text")!, {
    target: { value: "a long day of rain" },
  });
  await settle();
  fireEvent.click(screen.getByRole("button", { name: "Save postcard" }));
  await settle();
  expect(onClose).not.toHaveBeenCalled();
  expect(JSON.parse(localStorage.getItem(DRAFT_KEY)!).text).toBe("a long day of rain");
  expect(useStories.getState().stories).toEqual([]);
  expect(useToast.getState().toast?.message).toBe(en["storage.saveFailed"]);
});

it("a trip edit the device refuses keeps the trip composer open", async () => {
  const trip: Trip = {
    tripId: "t1",
    from: SH,
    to: MO,
    mode: "flight",
    date: "2024-03-15",
    carrier: null,
    note: null,
    addedAt: "2024-03-01T00:00:00.000Z",
  };
  useTrips.setState({ trips: [trip], updateTrip: vi.fn(async () => false) });
  const onClose = vi.fn();
  render(<TripComposer tripId="t1" onClose={onClose} />);
  fireEvent.click(screen.getByRole("button", { name: "Save trip" }));
  await settle();
  expect(onClose).not.toHaveBeenCalled();
});

it("a place the device refuses keeps the add-place form open", async () => {
  useVisits.setState({ addVisit: vi.fn(async () => null) });
  const onDone = vi.fn();
  render(<AddPlaceForm initialName="Our beach" initialCountry="FR" onDone={onDone} />);
  fireEvent.click(screen.getByRole("button", { name: "Add place" }));
  await settle();
  expect(onDone).not.toHaveBeenCalled();
});

it("a trip the device refuses shows no added toast and keeps the form", async () => {
  useTrips.setState({ addTrip: vi.fn(async () => null) });
  render(<TravelScreen />);
  fireEvent.click(screen.getByRole("button", { name: /New trip/ }));
  for (const [field, city] of [
    ["From", "Shanghai"],
    ["To", "Moscow"],
  ]) {
    const input = screen.getByRole("combobox", { name: field });
    fireEvent.change(input, { target: { value: city } });
    fireEvent.keyDown(input, { key: "Enter" });
  }
  fireEvent.click(screen.getByRole("button", { name: "Add trip" }));
  await settle();
  expect(useToast.getState().toast).toBeNull();
  // "New trip" hides while the form is open.
  expect(screen.queryByRole("button", { name: /New trip/ })).toBeNull();
});

it("a photo removal the device refuses shows no removed toast", async () => {
  const photos = [{ src: PNG, caption: null }];
  const visit = {
    visitId: "v1",
    place: SH,
    status: "visited" as const,
    favorite: false,
    date: null,
    note: null,
    photos,
    addedAt: "2024-03-01T00:00:00.000Z",
  };
  useVisits.setState({ visits: [visit], removePhoto: vi.fn(async () => false) });
  render(<PhotoGallery visitId="v1" photos={photos} placeName="Shanghai" />);
  fireEvent.click(screen.getByRole("button", { name: /View 1 photo/ }));
  fireEvent.click(screen.getByRole("button", { name: "Remove" }));
  await settle();
  expect(useToast.getState().toast).toBeNull();
});

it("a place note the device refuses is saved by the next blur once there is room", async () => {
  const v = (await useVisits.getState().addVisit({ place: SH, note: "first" }))!;
  render(<CityScreen cityId={SH.id} onBack={() => {}} />);
  const box = screen.getByTitle(en["city.note"]) as HTMLTextAreaElement;
  refuseWrites("visits");
  fireEvent.change(box, { target: { value: "Night view from the Bund" } });
  fireEvent.blur(box);
  await settle();
  expect(useToast.getState().toast?.message).toBe(en["storage.saveFailed"]);
  restoreWrites();
  fireEvent.focus(box);
  fireEvent.blur(box);
  await settle();
  const stored = databases.get("postcards")!.get("visits")!.get(v.visitId) as { note: string };
  expect(stored.note).toBe("Night view from the Bund");
});

const noteOnDisk = (visitId: string) =>
  (databases.get("postcards")!.get("visits")!.get(visitId) as { note: string | null }).note;

/** Type `text` into the note box and leave it, as tabbing away does. */
function typeAndLeave(box: HTMLTextAreaElement, text: string) {
  fireEvent.focus(box);
  fireEvent.change(box, { target: { value: text } });
  fireEvent.blur(box);
}

it("a refused place note never comes back over a newer one that landed", async () => {
  const v = (await useVisits.getState().addVisit({ place: SH, note: "first" }))!;
  render(<CityScreen cityId={SH.id} onBack={() => {}} />);
  const box = screen.getByTitle(en["city.note"]) as HTMLTextAreaElement;
  refuseWrites("visits", 1); // the first write only
  // Its refusal comes back only after the next line's save has gone out.
  typeAndLeave(box, "Night view");
  typeAndLeave(box, "Night view from the Bund"); // lands
  await settle();
  // Nothing typed: this blur writes only a note wrongly marked unsaved again.
  fireEvent.focus(box);
  fireEvent.blur(box);
  await settle();
  expect(noteOnDisk(v.visitId)).toBe("Night view from the Bund");
});

it("two refused place notes retry the newer one, the one the box shows", async () => {
  const v = (await useVisits.getState().addVisit({ place: SH, note: "first" }))!;
  render(<CityScreen cityId={SH.id} onBack={() => {}} />);
  const box = screen.getByTitle(en["city.note"]) as HTMLTextAreaElement;
  refuseWrites("visits");
  typeAndLeave(box, "Night view");
  typeAndLeave(box, "Night view from the Bund");
  await settle();
  restoreWrites();
  fireEvent.focus(box);
  fireEvent.blur(box);
  await settle();
  expect(noteOnDisk(v.visitId)).toBe("Night view from the Bund");
});

it("a refused place note is never written into the next place the page opens", async () => {
  await useVisits.getState().addVisit({ place: SH, note: "Shanghai memory" });
  const mo = (await useVisits.getState().addVisit({ place: MO, note: "Moscow memory" }))!;
  // A new cityId on the same CityScreen, as App.tsx renders it when a nearby
  // monument or airport row on a place page opens another place.
  const { rerender } = render(<CityScreen cityId={SH.id} onBack={() => {}} />);
  refuseWrites("visits");
  const shanghaiBox = screen.getByTitle(en["city.note"]) as HTMLTextAreaElement;
  typeAndLeave(shanghaiBox, "Night view from the Bund");
  await settle();
  rerender(<CityScreen cityId={MO.id} onBack={() => {}} />);
  await settle();
  restoreWrites();
  const box = screen.getByTitle(en["city.note"]) as HTMLTextAreaElement;
  fireEvent.focus(box);
  fireEvent.blur(box);
  await settle();
  expect(noteOnDisk(mo.visitId)).toBe("Moscow memory");
});
