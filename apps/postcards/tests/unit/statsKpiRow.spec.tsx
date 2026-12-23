// With the strip down to countries and cities, Stats is where a logged airport is
// counted; and with no tile to show, the counts row has no child at all, which is
// what lets `.kpi-row:empty` hide it.
import { describe, it, expect, afterEach, beforeEach } from "vitest";
import { render, within, cleanup } from "@testing-library/react";
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { dirname, join } from "node:path";
import { StatsView } from "../../src/features/stats/StatsView";
import { useVisits } from "../../src/lib/store/useVisits";
import { useFilters, DEFAULT_FILTERS } from "../../src/lib/store/useFilters";
import { useUi } from "../../src/lib/store/useUi";
import { initReferenceDataSync } from "../../src/lib/reference/referenceData";
import type { PlaceRef, Visit } from "../../src/lib/schema/models";
import type { Airport, City, HeritageSite, Subdivision } from "../../src/lib/reference/types";

const here = dirname(fileURLToPath(import.meta.url));
const read = (name: string) => JSON.parse(readFileSync(join(here, "..", "..", "public", "reference", name), "utf8"));
initReferenceDataSync(
  read("cities-all.json") as City[],
  read("subdivisions.json") as Subdivision[],
  read("airports.json") as Airport[],
  read("heritage.json") as HeritageSite[],
);

const mk = (place: PlaceRef): Visit => ({
  visitId: `v-${place.kind}-${place.id}`,
  place,
  date: null,
  note: null,
  status: "visited",
  favorite: false,
  addedAt: new Date().toISOString(),
});

beforeEach(() => {
  localStorage.clear();
  useFilters.setState({ ...DEFAULT_FILTERS });
  useUi.setState({ placesViewRequest: null });
});
afterEach(() => cleanup());

describe("Stats counts row", () => {
  it("shows a logged airport as a count of 1", () => {
    useVisits.setState({ visits: [mk({ kind: "airport", id: "CDG", name: "Charles de Gaulle (CDG)", countryId: "FR" })] });
    const stats = render(<StatsView />);
    const tile = within(stats.container.querySelector(".kpi-row") as HTMLElement)
      .getAllByRole("button")
      .find((b) => b.querySelector(".kpi-label")?.textContent === "airports");
    expect(tile?.querySelector(".kpi-num")?.textContent).toBe("1");
  });

  it("is empty, so .kpi-row:empty hides it, when only a country is logged", () => {
    useVisits.setState({ visits: [mk({ kind: "country", id: "IT", name: "Italy", countryId: "IT" })] });
    const stats = render(<StatsView />);
    const row = stats.container.querySelector(".kpi-row") as HTMLElement;
    expect(row.childNodes.length).toBe(0);
    expect(row.matches(":empty")).toBe(true);
  });
});
