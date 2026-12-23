import { describe, it, expect, afterEach } from "vitest";
import { render, screen, act, cleanup } from "@testing-library/react";
import { StatStrip } from "../../src/features/stats/StatStrip";
import { useVisits } from "../../src/lib/store/useVisits";
import { useUi } from "../../src/lib/store/useUi";
import type { Visit } from "../../src/lib/schema/models";

afterEach(() => {
  cleanup();
  useVisits.setState({ visits: [] });
});

const wish = (id: string): Visit => ({
  visitId: `v-${id}`,
  place: { kind: "country", id, name: id, countryId: id },
  date: null,
  note: null,
  status: "wishlist",
  favorite: false,
  addedAt: new Date().toISOString(),
});

describe("StatStrip", () => {
  it("keeps its counter buttons (and focus) across a store update", () => {
    render(<StatStrip />);
    const before = screen.getAllByRole("button")[0]!;
    before.focus();
    act(() => useVisits.setState({ visits: [wish("FR")] }));
    const after = screen.getAllByRole("button")[0]!;
    expect(after).toBe(before);
    expect(document.activeElement).toBe(before);
  });

  it("counts the want list and favourites, and opens each in one tap", () => {
    const visits: Visit[] = [wish("FR"), wish("IT"), { ...wish("JP"), status: "visited", favorite: true }];
    useVisits.setState({ visits });
    render(<StatStrip />);
    const want = screen.getByRole("button", { name: "Open your want" });
    const fav = screen.getByRole("button", { name: "Open your fav" });
    expect(want.textContent).toBe("2want");
    expect(fav.textContent).toBe("1fav");
    act(() => want.click());
    expect(useUi.getState().placesViewRequest?.view).toBe("wishlist");
    act(() => fav.click());
    expect(useUi.getState().placesViewRequest?.view).toBe("favorites");
  });
});
