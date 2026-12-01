import { it, expect, afterEach } from "vitest";
import { render, screen, cleanup } from "@testing-library/react";
import { JournalScreen } from "../../src/features/journal/JournalScreen";
import { useTrips } from "../../src/lib/store/useTrips";
import { useStories } from "../../src/lib/store/useStories";
import { useVisits } from "../../src/lib/store/useVisits";

afterEach(() => cleanup());

// Settings no longer opens Publish, so the Journal's door stays open even with
// no story and no trip: someone with visited places alone can still publish.
it("the Journal offers Publish to someone with visited places and nothing else", () => {
  const place = { kind: "city", id: "1796236", name: "Shanghai", countryId: "CN", lat: 31.22, lon: 121.46 } as const;
  useTrips.setState({ trips: [] });
  useStories.setState({ loaded: true, stories: [] });
  useVisits.setState({ visits: [{ place, status: "visited", date: "2024-07-01", addedAt: "x" }] } as never);
  render(<JournalScreen />);
  expect(screen.getAllByRole("button", { name: /Publish/ }).length).toBeGreaterThan(0);
});
