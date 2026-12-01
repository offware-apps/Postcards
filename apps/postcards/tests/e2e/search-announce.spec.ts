import { test, expect } from "@playwright/test";
import { openApp } from "./nav-helper";

// Focus stays in the search box when Shift+Enter marks a result, so the polite
// live region is what tells a screen reader which place was marked.
test("Shift+Enter in the search box announces which place was marked", async ({ page }) => {
  await openApp(page);
  const search = page.getByLabel("Search a city or country");
  const live = page.locator(".search [role=status]");

  await search.fill("Tokyo");
  // The row's name is the place's name, which the announcement repeats.
  const first = (await page.locator("#search-opt-0 .result-name").textContent())!;
  await search.press("Shift+Enter");
  await expect(live).toHaveText(`${first} marked visited`);

  // Shortening the query ends the announcement; the region reads the result count again.
  await search.press("Backspace");
  await expect(live).toHaveText(/^\d+ results?$/);
});

// A second Shift+Enter removes the place, so the region must stop saying it was marked.
test("Shift+Enter on a marked result gives the live region back to the count", async ({ page }) => {
  await openApp(page);
  const search = page.getByLabel("Search a city or country");
  const live = page.locator(".search [role=status]");
  const add = page.locator("#search-results [role=row]").first().locator(".result-add");

  await search.fill("Tokyo");
  const first = (await page.locator("#search-opt-0 .result-name").textContent())!;
  await search.press("Shift+Enter");
  await expect(add).toHaveClass(/chip-on/);
  await expect(live).toHaveText(`${first} marked visited`);

  await search.press("Shift+Enter");
  await expect(add).not.toHaveClass(/chip-on/);
  await expect(live).toHaveText(/^\d+ results?$/);
});

// A screen reader speaks only when the live region's text changes, so two
// same-named places marked in a row must still change it.
test("marking a second same-named place is announced again", async ({ page }) => {
  await openApp(page);
  const search = page.getByLabel("Search a city or country");
  const live = page.locator(".search [role=status]");

  await search.fill("Springfield");
  await expect(page.locator("#search-opt-0 .result-name")).toHaveText("Springfield");
  await expect(page.locator("#search-opt-1 .result-name")).toHaveText("Springfield");

  await search.press("Shift+Enter");
  await expect(live).toHaveText("Springfield marked visited");
  const firstText = await live.textContent();

  await search.press("ArrowDown");
  await search.press("ArrowDown");
  await search.press("Shift+Enter");
  const rows = page.locator("#search-results [role=row]");
  await expect(rows.nth(1).locator(".result-add")).toHaveClass(/chip-on/);
  // Raw text: toHaveText would normalise away the one character that differs.
  await expect.poll(() => live.textContent()).not.toBe(firstText);
  await expect(live).toHaveText(/^Springfield marked visited/);
});
