import { test, expect, type Page } from "@playwright/test";
import { gotoTab, openApp, openAppWithVisits } from "./nav-helper";

// On a phone a control must answer a finger: it dims while pressed, never paints
// the browser's highlight box, and never selects its label when held.
test.use({ viewport: { width: 390, height: 844 }, hasTouch: true, isMobile: true });

const computed = (page: Page, selector: string, prop: string) =>
  page.locator(selector).first().evaluate((el, p) => getComputedStyle(el).getPropertyValue(p), prop);

/** Assert the first `selector` reads dimmer with `:active` forced on it than at rest. */
async function expectDimsWhenPressed(page: Page, selector: string): Promise<void> {
  const rest = Number(await computed(page, selector, "opacity"));
  const cdp = await page.context().newCDPSession(page);
  await cdp.send("DOM.enable");
  await cdp.send("CSS.enable");
  const { root } = await cdp.send("DOM.getDocument", { depth: 0 });
  const { nodeId } = await cdp.send("DOM.querySelector", { nodeId: root.nodeId, selector });
  await cdp.send("CSS.forcePseudoState", { nodeId, forcedPseudoClasses: ["active"] });
  expect(Number(await computed(page, selector, "opacity")), `${selector} while pressed`).toBeLessThan(rest);
  await cdp.send("CSS.forcePseudoState", { nodeId, forcedPseudoClasses: [] });
}

test("the tab bar and the map buttons dim while pressed, select no label and paint no highlight", async ({ page }) => {
  await openApp(page);
  await expect(page.locator(".map-btn").first()).toBeVisible();
  await expectDimsWhenPressed(page, ".bottom-nav button");
  await expectDimsWhenPressed(page, ".map-btn");
  expect(await computed(page, ".bottom-nav button", "user-select")).toBe("none");
  expect(await computed(page, "html", "-webkit-tap-highlight-color")).toBe("rgba(0, 0, 0, 0)");
  // A disclosure's summary is a control too.
  await page.getByRole("button", { name: "Settings", exact: true }).click();
  const summary = ".settings-details > summary";
  await expect(page.locator(summary).first()).toBeVisible();
  await expectDimsWhenPressed(page, summary);
  expect(await computed(page, summary, "user-select")).toBe("none");
});

test("a row toggle and a locked passport flag dim while pressed", async ({ page }) => {
  // Places lists only the user's own places, so seed one row.
  await openAppWithVisits(page, ["Paris"]);
  await gotoTab(page, "Places");
  await expect(page.locator(".city-row .star-btn").first()).toBeVisible();
  await expectDimsWhenPressed(page, ".city-row .star-btn");
  expect(await computed(page, ".city-row .star-btn", "user-select")).toBe("none");
  // A locked flag rests dimmed already, below the pressed look of other controls.
  await page.getByRole("button", { name: "Passport" }).click();
  await page.getByRole("button", { name: /still to collect/ }).click();
  await expect(page.locator(".flag-locked").first()).toBeVisible();
  await expectDimsWhenPressed(page, ".flag-locked");
});

test("a place picker's option row dims while pressed and selects no label", async ({ page }) => {
  await openApp(page);
  await gotoTab(page, "Trips");
  await page.getByRole("button", { name: "New trip" }).click();
  await page.getByLabel("From", { exact: true }).fill("Paris");
  const option = '.results li[role="option"]';
  await expect(page.locator(option).first()).toBeVisible();
  await expectDimsWhenPressed(page, option);
  expect(await computed(page, option, "user-select")).toBe("none");
});
