import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import { render, screen, fireEvent, cleanup, act } from "@testing-library/react";
vi.mock("idb", () => import("./fakeIdb"));
const download = vi.fn(async (_name: string, _text: string, _type: string) => {});
vi.mock("../../src/lib/download", async (orig) => ({
  ...(await orig<typeof import("../../src/lib/download")>()),
  download: (name: string, text: string, type: string) => download(name, text, type),
}));
import { clearDatabases } from "./fakeIdb";
import * as db from "../../src/lib/db/visitsDb";
import { Backup } from "../../src/features/backup/Backup";
import { PlacesScreen } from "../../src/features/visits/PlacesScreen";
import { SyncSection } from "../../src/features/settings/SyncSection";
import { PublishScreen } from "../../src/features/publish/PublishScreen";
import { JournalScreen } from "../../src/features/journal/JournalScreen";
import { serializeFile } from "../../src/features/backup/exportJson";
import { useVisits } from "../../src/lib/store/useVisits";
import { useTrips } from "../../src/lib/store/useTrips";
import { useStories } from "../../src/lib/store/useStories";
import type { Visit } from "../../src/lib/schema/models";

// An export taken before the startup read has loaded the visits holds no
// place, and a full backup resets the reminder clock: every control that
// exports the stores is disabled or hidden until all three have loaded. The
// tests deliver through the .json paths (Export data, both reminders, Sync's
// download); the .zip, .csv and .md buttons are checked for `disabled` only.

(globalThis as { indexedDB?: unknown }).indexedDB = {};

const paris: Visit = {
  visitId: "stored-paris",
  place: { kind: "city", id: "2988507", name: "Paris", countryId: "FR" },
  status: "visited",
  favorite: false,
  date: "2019-08-12",
  note: "honeymoon",
  addedAt: "2020-01-01T00:00:00.000Z",
  updatedAt: "2020-01-01T00:00:00.000Z",
};
const trip = {
  tripId: "t1",
  from: paris.place,
  to: paris.place,
  mode: "train" as const,
  date: null,
  carrier: null,
  note: null,
  addedAt: "2020-01-01T00:00:00.000Z",
};
// The number of places in each delivered portable file (every delivery these
// tests can make is a .json one).
const placesPerFile = () =>
  download.mock.calls.map((c) => (JSON.parse(c[1]) as { visits: unknown[] }).visits.length);
// Wait up to 3 s for a delivery that should never come, then carry on.
const waitForAnyDelivery = () =>
  vi
    .waitFor(
      () => {
        if (!download.mock.calls.length) throw new Error("no delivery yet");
      },
      { timeout: 3000 },
    )
    .catch(() => {});

beforeEach(async () => {
  clearDatabases();
  localStorage.clear();
  download.mockClear();
  await db.putVisit(paris); // on disk, not yet read: the startup read is still running
  useVisits.setState({ visits: [], loaded: false });
  useTrips.setState({ trips: [trip], loaded: true }); // trips landed first
  useStories.setState({ stories: [], loaded: true });
});
afterEach(cleanup);

const OVERDUE = String(Date.UTC(2020, 0, 1)); // a last backup long past the reminder interval

describe("before the startup read has loaded the visits", () => {
  it("Backup's exports are disabled and deliver nothing, then Export data delivers Paris", async () => {
    render(<Backup />);
    const exports = ["Save everything (.zip)", "Export data (.json)", "Export places (.csv)", "Export summary (.md)"];
    const disabled = () => exports.map((name) => (screen.getByRole("button", { name }) as HTMLButtonElement).disabled);
    expect(disabled()).toEqual([true, true, true, true]);
    fireEvent.click(screen.getByRole("button", { name: "Export data (.json)" }));
    await waitForAnyDelivery();
    expect([placesPerFile(), localStorage.getItem("postcards-last-backup")]).toEqual([[], null]);

    await act(() => useVisits.getState().load());
    expect(disabled()).toEqual([false, false, false, false]);
    fireEvent.click(screen.getByRole("button", { name: "Export data (.json)" }));
    await vi.waitFor(() => expect(placesPerFile()).toEqual([1]));
  });

  it("Backup's own reminder is not shown, then backs up Paris", async () => {
    localStorage.setItem("postcards-last-backup", OVERDUE);
    render(<Backup />);
    expect(screen.queryByRole("button", { name: "Back up now" })).toBeNull();

    await act(() => useVisits.getState().load());
    fireEvent.click(screen.getByRole("button", { name: "Back up now" }));
    await vi.waitFor(() => expect(placesPerFile()).toEqual([1]));
  });

  it("Backup opened before any store has loaded shows its reminder once they have", async () => {
    localStorage.setItem("postcards-last-backup", OVERDUE);
    useTrips.setState({ trips: [], loaded: false }); // nothing has landed yet
    render(<Backup />);
    expect(screen.queryByRole("button", { name: "Back up now" })).toBeNull();

    await act(async () => {
      useTrips.setState({ loaded: true });
      await useVisits.getState().load();
    });
    expect(screen.getByRole("button", { name: "Back up now" })).toBeTruthy();
  });

  it("Sync's Download data file is disabled, then delivers Paris", async () => {
    render(<SyncSection />);
    const button = () => screen.getByRole("button", { name: "Download data file" }) as HTMLButtonElement;
    expect(button().disabled).toBe(true);

    await act(() => useVisits.getState().load());
    expect(button().disabled).toBe(false);
    fireEvent.click(button());
    await vi.waitFor(() => expect(placesPerFile()).toEqual([1]));
  });

  it("Publish's download and GitHub push are disabled, then enabled", async () => {
    render(<PublishScreen onClose={() => {}} />);
    fireEvent.click(screen.getByRole("button", { name: /Push to GitHub Pages/ }));
    const disabled = () =>
      ["⬇ Download index.html", "Push to GitHub"].map(
        (name) => (screen.getByRole("button", { name }) as HTMLButtonElement).disabled,
      );
    expect(disabled()).toEqual([true, true]);

    await act(() => useVisits.getState().load());
    expect(disabled()).toEqual([false, false]);
  });

  it("Journal's Export journal (.md) is disabled for a story saved before the stories read, then enabled", async () => {
    // Visits and trips have loaded; the stories read has not, and a story is
    // saved meanwhile, so the button shows (it needs a story) but must wait.
    await useVisits.getState().load();
    useStories.setState({ loaded: false });
    await useStories.getState().addStory({ place: paris.place, date: "2024-07-01", title: "Louvre", text: "t" });
    render(<JournalScreen />);
    const button = () => screen.getByRole("button", { name: "Export journal (.md)" }) as HTMLButtonElement;
    expect(button().disabled).toBe(true);

    act(() => useStories.setState({ loaded: true })); // the stories read lands
    expect(button().disabled).toBe(false);
  });

  it("the Places backup reminder is not shown, then backs up Paris", async () => {
    localStorage.setItem("postcards-last-backup", OVERDUE);
    render(<PlacesScreen />);
    expect(screen.queryByRole("button", { name: "Back up now" })).toBeNull();

    await act(() => useVisits.getState().load());
    fireEvent.click(screen.getByRole("button", { name: "Back up now" }));
    await vi.waitFor(() => expect(placesPerFile()).toEqual([1]));
  });
});

describe("a full restore into an empty device", () => {
  it("leaves Backup's reminder hidden: the user has just restored from a backup", async () => {
    // Unlike the other tests, nothing is stored (no Paris on disk, no trip) and
    // there was never a backup: once the restore fills the stores, a backup is
    // due (isBackupDue), so without the hide the reminder would show.
    clearDatabases();
    useTrips.setState({ trips: [], loaded: true });
    await useVisits.getState().load();
    const { container } = render(<Backup />);
    const file = new File([serializeFile([paris], [], [])], "places.postcards.json", { type: "application/json" });
    fireEvent.change(container.querySelector('input[type="file"]')!, { target: { files: [file] } });
    await screen.findByText(/Restored/);
    expect(useVisits.getState().visits).toHaveLength(1);
    expect(screen.queryByRole("button", { name: "Back up now" })).toBeNull();
  });
});
