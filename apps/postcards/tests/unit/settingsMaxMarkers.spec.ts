import { describe, it, expect, beforeEach, vi } from "vitest";

// The store reads localStorage once, when its module loads: each case sets the
// storage first and imports a fresh copy of the module.
async function freshMaxMarkers(): Promise<number> {
  vi.resetModules();
  const { useSettings } = await import("../../src/lib/store/useSettings");
  return useSettings.getState().maxMarkers;
}

beforeEach(() => {
  localStorage.clear();
});

// The cap also limits the browsable airports, stations and monuments: at 25 a
// fresh install's Western Europe view drops Paris CDG, so 100 stays the default.
describe("'Most markers on screen' (maxMarkers, stored under postcards-max-markers)", () => {
  it("starts at 100 when nothing is stored", async () => {
    expect(await freshMaxMarkers()).toBe(100);
  });

  it("keeps a stored choice", async () => {
    localStorage.setItem("postcards-max-markers", "25");
    expect(await freshMaxMarkers()).toBe(25);
  });

  it("falls back to 100 on a stored 77, which is not one of the picker's choices", async () => {
    localStorage.setItem("postcards-max-markers", "77");
    expect(await freshMaxMarkers()).toBe(100);
  });
});
