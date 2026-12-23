import { describe, it, expect } from "vitest";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { renderReaderHtml } from "../../src/lib/publish/renderReader";

// Vitest runs from apps/postcards (jsdom rewrites import.meta.url, so cwd it is).
const CSS = readFileSync(join(process.cwd(), "src/styles.css"), "utf8");

/**
 * Each `:hover` rule's selector, with the media conditions of the blocks around it.
 * Descends into every rule that holds rules, @supports, @container, @layer and
 * nested style rules included, so a hover look inside one is still counted.
 */
function hoverRules(rules: CSSRuleList, media: string[] = []): { selector: string; media: string[] }[] {
  return [...rules].flatMap((r) => {
    const inner = r instanceof CSSMediaRule ? [...media, r.media.mediaText] : media;
    const own = r instanceof CSSStyleRule && r.selectorText.includes(":hover") ? [{ selector: r.selectorText, media }] : [];
    const nested = "cssRules" in r ? hoverRules((r as CSSGroupingRule).cssRules, inner) : [];
    return [...own, ...nested];
  });
}

/** The parsed rules of `css`, through a style element in the test document. */
function sheetRules(css: string): CSSRuleList {
  const style = document.createElement("style");
  style.textContent = css;
  document.head.append(style);
  return style.sheet!.cssRules;
}

/** The hover selectors of `css` that no (hover: hover) block wraps. */
function looseHovers(css: string): string[] {
  const hovers = hoverRules(sheetRules(css));
  expect(hovers.length).toBeGreaterThan(0);
  return hovers.filter((r) => !r.media.some((m) => m.includes("(hover: hover)"))).map((r) => r.selector);
}

// The published journey page carries its own stylesheet, opened by friends on their phones.
const READER_CSS = new DOMParser()
  .parseFromString(renderReaderHtml(null), "text/html")
  .querySelector("style")!.textContent!;

describe("touch feel stylesheet", () => {
  it("shows every hover look only inside a (hover: hover) media block", () => {
    expect(looseHovers(CSS), "hover rules outside a (hover: hover) block").toEqual([]);
  });

  it("does the same on the published journey page, which also dims a pressed control and paints no tap highlight", () => {
    expect(looseHovers(READER_CSS), "reader hover rules outside a (hover: hover) block").toEqual([]);
    // jsdom drops the vendor property when it parses the rule, so read the text.
    expect(READER_CSS).toMatch(/\bhtml\s*\{\s*-webkit-tap-highlight-color:\s*transparent/);
    const pressed = [...sheetRules(READER_CSS)].find(
      (r): r is CSSStyleRule => r instanceof CSSStyleRule && r.selectorText.includes(":active:not(:disabled)"),
    );
    expect(Number(pressed?.style.opacity)).toBeLessThan(1);
  });
});
