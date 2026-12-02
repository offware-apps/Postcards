import { describe, it, expect, beforeEach, afterEach } from "vitest";
import { render, screen, cleanup, fireEvent } from "@testing-library/react";
import { SettingsScreen } from "../../src/features/settings/SettingsScreen";
import { useSettings } from "../../src/lib/store/useSettings";

beforeEach(() => localStorage.clear());
afterEach(() => cleanup());

// One "Your markers" choice stands for the two settings the map reads.
describe("the Your markers choice", () => {
  const picker = () => screen.getByLabelText("Your markers") as HTMLSelectElement;

  it.each([
    [false, true, "every"],
    [false, false, "thin"],
    [true, true, "area"],
  ])("reads optimize=%s, show every place=%s as %s", (optimize, showAll, mode) => {
    useSettings.setState({ optimizeMarkers: optimize, showAllMarkers: showAll });
    render(<SettingsScreen />);
    expect(picker().value).toBe(mode);
  });

  it.each([
    ["every", false, true],
    ["thin", false, false],
    ["area", true, true],
  ])("%s writes optimize=%s, show every place=%s", (mode, optimize, showAll) => {
    // Seed the opposite of what the choice writes, so a write that does nothing fails.
    useSettings.setState({ optimizeMarkers: !optimize, showAllMarkers: !showAll });
    render(<SettingsScreen />);
    fireEvent.change(picker(), { target: { value: mode } });
    expect(useSettings.getState().optimizeMarkers).toBe(optimize);
    expect(useSettings.getState().showAllMarkers).toBe(showAll);
  });
});
