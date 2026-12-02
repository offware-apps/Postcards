import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
vi.mock("idb", () => import("./fakeIdb"));
import { clearDatabases } from "./fakeIdb";
import { render, screen, fireEvent, cleanup, waitFor } from "@testing-library/react";
import { TripComposer } from "../../src/features/travel/TripComposer";
import { useTrips } from "../../src/lib/store/useTrips";
import { useVisits } from "../../src/lib/store/useVisits";
import type { PlaceRef, Trip } from "../../src/lib/schema/models";

// TripComposer saved against the real trip store (tripComposer.spec.tsx stubs it).
(globalThis as { indexedDB?: unknown }).indexedDB = {};
const P = (id: string): PlaceRef => ({ kind: "country", id, name: id, countryId: id });

beforeEach(() => {
  clearDatabases();
  const trip: Trip = {
    tripId: "t1",
    from: P("FR"),
    to: P("JP"),
    stops: [P("FR"), P("KR"), P("JP")],
    stopDates: ["2024-03-10", "2024-03-16", "2024-03-20"],
    mode: "flight",
    date: "2024-03-10",
    carrier: null,
    note: null,
    addedAt: "2024-03-01T00:00:00.000Z",
  };
  useTrips.setState({ trips: [trip], loaded: true });
  useVisits.setState({ visits: [], loaded: true });
});
afterEach(cleanup);

describe("TripComposer with a five-digit year on an unmoved stop", () => {
  it("keeps that stop's stored date and the trip's date", async () => {
    let closed = false;
    render(<TripComposer tripId="t1" onClose={() => (closed = true)} />);
    fireEvent.change(screen.getByLabelText("Date at FR"), { target: { value: "20245-03-10" } });
    fireEvent.click(screen.getByRole("button", { name: "Save trip" }));
    await waitFor(() => expect(closed).toBe(true));
    const after = useTrips.getState().trips[0]!;
    expect(after.stopDates).toEqual(["2024-03-10", "2024-03-16", "2024-03-20"]);
    expect(after.date).toBe("2024-03-10");
  });
});
