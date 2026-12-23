import { describe, it, expect } from "vitest";
import { serializeFile } from "../../src/features/backup/exportJson";
import { importFile } from "../../src/features/backup/importJson";
import { MAX_PHOTOS_PER_VISIT, normalizeVisitPhotos, type Story, type Visit } from "../../src/lib/schema/models";

function visit(): Visit {
  return {
    visitId: crypto.randomUUID(),
    place: { kind: "city", id: "paris-fr", name: "Paris", countryId: "FR" },
    date: "2019-08-12",
    note: "first trip",
    status: "visited" as const,
    favorite: false,
    addedAt: new Date().toISOString(),
  };
}

describe("backup round-trip (SC-003)", () => {
  it("export -> import restores identical visits", () => {
    const original = [visit()];
    const text = serializeFile(original);
    const result = importFile(text);
    expect(result.ok).toBe(true);
    if (result.ok) expect(result.visits).toEqual(original);
  });
});

describe("a file listing one place twice", () => {
  it("restores one record that stays visited and keeps the note, earliest date, folder and star", () => {
    // The pair an earlier build's startup race could leave: the stored record,
    // then a mark of the same place under a new id, dated the day it was made.
    const stored: Visit = {
      ...visit(),
      visitId: "stored",
      favorite: true,
      date: "2020-01-01",
      note: "honeymoon",
      folder: "France",
      addedAt: "2020-01-01T00:00:00.000Z",
      updatedAt: "2020-01-01T00:00:00.000Z",
    };
    const mark: Visit = {
      ...stored,
      visitId: "zz-mark",
      status: "wishlist",
      favorite: false,
      date: "2026-01-01",
      note: null,
      folder: undefined,
      addedAt: "2026-01-01T00:00:00.000Z",
      updatedAt: "2026-01-01T00:00:00.000Z",
    };
    const result = importFile(serializeFile([stored, mark]));
    expect(result.ok).toBe(true);
    if (!result.ok) return;
    const got = result.visits.map(({ status, note, date, folder, favorite }) => ({ status, note, date, folder, favorite }));
    expect(got).toEqual([
      { status: "visited", note: "honeymoon", date: "2020-01-01", folder: "France", favorite: true },
    ]);
  });
});

describe("a file listing one place many times", () => {
  let photoSeq = 0;
  const tinyPhoto = () => {
    const n = photoSeq++;
    const bytes = String.fromCharCode((n >> 16) & 255, (n >> 8) & 255, n & 255);
    return { src: "data:image/gif;base64," + btoa(bytes), caption: null };
  };
  const records = (n: number, photosEach: number, places: "one place" | "distinct places"): Visit[] =>
    Array.from({ length: n }, (_, i) => {
      const stamp = new Date(Date.UTC(2020, 0, 1) + i * 1000).toISOString();
      return {
        visitId: `v${i}`,
        place: { kind: "city", id: places === "one place" ? "2988507" : `p${i}`, name: "Paris", countryId: "FR" },
        status: "visited",
        favorite: false,
        date: null,
        note: null,
        photos: Array.from({ length: photosEach }, tinyPhoto),
        addedAt: stamp,
        updatedAt: stamp,
      };
    });
  const timeImport = (list: Visit[]) => {
    const text = serializeFile(list);
    const t0 = performance.now();
    const result = importFile(text);
    const ms = performance.now() - t0;
    if (!result.ok) throw new Error(result.error);
    return { ms, visits: result.visits };
  };

  // The joins are linear: the one-place file costs about what as many distinct
  // places do. The bound allows twice that plus 500 ms of timer noise on a busy
  // host; a join quadratic in the records or the photos misses it by far at
  // these sizes.
  it.each([
    [20000, 0],
    [1000, 48],
  ])("of %i records, %i photos each, imports in about the time of distinct places", (n, photosEach) => {
    const onePlace = timeImport(records(n, photosEach, "one place"));
    const distinctPlaces = timeImport(records(n, photosEach, "distinct places"));
    expect(onePlace.visits).toHaveLength(1);
    // The joined gallery is full, or empty where the records hold no photo.
    expect(onePlace.visits[0]!.photos?.length ?? 0).toBe(photosEach ? MAX_PHOTOS_PER_VISIT : 0);
    expect(onePlace.ms).toBeLessThan(distinctPlaces.ms * 2 + 500);
  }, 120_000);
});

describe("postcard photos", () => {
  const dataUrl =
    "data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAAC0lEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==";

  it("accepts a legacy inline photo and migrates it into the gallery on import", () => {
    const original = [{ ...visit(), photo: dataUrl }];
    const text = serializeFile(original);
    const result = importFile(text);
    expect(result.ok).toBe(true);
    if (result.ok) {
      // Legacy single `photo` is migrated to `photos[0]` (import normalizes to v3).
      expect(result.visits[0]!.photo).toBeUndefined();
      expect(result.visits[0]!.photos).toEqual([{ src: dataUrl, caption: null }]);
    }
  });

  it("rejects a photo that is an external URL (privacy: photos must be inline)", () => {
    const text = JSON.stringify({
      format: "postcards",
      schemaVersion: 1,
      exportedAt: new Date().toISOString(),
      visits: [{ ...visit(), photo: "https://evil.example/track.png" }],
    });
    expect(importFile(text)).toMatchObject({ ok: false });
  });

  it("migrates a legacy single `photo` into the `photos` gallery", () => {
    const legacy: Visit = { ...visit(), photo: dataUrl };
    const migrated = normalizeVisitPhotos(legacy);
    expect(migrated.photo).toBeUndefined();
    expect(migrated.photos).toEqual([{ src: dataUrl, caption: null }]);
  });

  it("round-trips a multi-photo gallery with captions", () => {
    const original: Visit[] = [
      { ...visit(), photos: [{ src: dataUrl, caption: "the monument" }, { src: dataUrl, caption: null }] },
    ];
    const result = importFile(serializeFile(original));
    expect(result.ok).toBe(true);
    if (result.ok) {
      expect(result.visits[0]!.photos).toHaveLength(2);
      expect(result.visits[0]!.photos![0]!.caption).toBe("the monument");
    }
  });

  it("rejects a gallery photo whose src is an external URL", () => {
    const text = JSON.stringify({
      format: "postcards",
      schemaVersion: 3,
      exportedAt: new Date().toISOString(),
      visits: [{ ...visit(), photos: [{ src: "https://evil.example/track.png" }] }],
    });
    expect(importFile(text)).toMatchObject({ ok: false });
  });
});

describe("import security (SC-008, Constitution VI)", () => {
  it("rejects malformed JSON", () => {
    expect(importFile("{not json")).toMatchObject({ ok: false });
  });

  it("rejects a file without the format marker", () => {
    expect(importFile(JSON.stringify({ visits: [] }))).toMatchObject({ ok: false });
  });

  it("rejects valid-JSON non-objects gracefully (null, string, array)", () => {
    // Regression: `JSON.parse("null")` parses fine, and reading `.format` off it
    // used to throw an uncaught TypeError instead of returning { ok: false }.
    expect(importFile("null")).toMatchObject({ ok: false });
    expect(importFile('"postcards"')).toMatchObject({ ok: false });
    expect(importFile("[]")).toMatchObject({ ok: false });
  });

  it("rejects a place name that sanitizes to empty (invisible characters only)", () => {
    const text = JSON.stringify({
      format: "postcards",
      schemaVersion: 1,
      exportedAt: new Date().toISOString(),
      visits: [
        {
          visitId: crypto.randomUUID(),
          place: { kind: "city", id: "x", name: "\u200b\u202e", countryId: "FR" },
          date: null,
          note: null,
          status: "visited" as const,
          favorite: false,
          addedAt: new Date().toISOString(),
        },
      ],
    });
    // A lone U+200B + U+202E passes min(1) on the raw input but sanitizes to "" — accepting it
    // would poison the store with a file that can never round-trip.
    expect(importFile(text)).toMatchObject({ ok: false });
  });

  it("rejects a newer schema version", () => {
    const text = JSON.stringify({
      format: "postcards",
      schemaVersion: 99,
      exportedAt: new Date().toISOString(),
      visits: [],
    });
    expect(importFile(text)).toMatchObject({ ok: false });
  });

  it("rejects unknown keys (strict)", () => {
    const text = JSON.stringify({
      format: "postcards",
      schemaVersion: 1,
      exportedAt: new Date().toISOString(),
      visits: [],
      malicious: { __proto__: { polluted: true } },
    });
    expect(importFile(text)).toMatchObject({ ok: false });
  });

  it("rejects unknown keys inside a nested place object (strict)", () => {
    const text = JSON.stringify({
      format: "postcards",
      schemaVersion: 1,
      exportedAt: new Date().toISOString(),
      visits: [
        {
          visitId: crypto.randomUUID(),
          place: { kind: "city", id: "paris-fr", name: "Paris", countryId: "FR", evil: 1 },
          date: null,
          note: null,
          status: "visited" as const,
          favorite: false,
          addedAt: new Date().toISOString(),
        },
      ],
    });
    expect(importFile(text)).toMatchObject({ ok: false });
  });

  it("merges duplicate places on import (FR-015)", () => {
    const mk = (note: string) => ({
      visitId: crypto.randomUUID(),
      place: { kind: "city", id: "paris-fr", name: "Paris", countryId: "FR" },
      date: null,
      note,
      status: "visited" as const,
      favorite: false,
      addedAt: new Date().toISOString(),
    });
    const text = JSON.stringify({
      format: "postcards",
      schemaVersion: 1,
      exportedAt: new Date().toISOString(),
      visits: [mk("first"), mk("second")],
    });
    const result = importFile(text);
    expect(result.ok).toBe(true);
    if (result.ok) {
      expect(result.visits).toHaveLength(1);
      expect(result.warnings.length).toBeGreaterThan(0);
    }
  });

  it("keeps one visit per visitId, as the keyed store does (last wins)", () => {
    const mk = (id: string, name: string) => ({
      visitId: "same",
      place: { kind: "city", id, name, countryId: "FR" },
      date: null,
      note: null,
      status: "visited" as const,
      favorite: false,
      addedAt: new Date().toISOString(),
    });
    const text = JSON.stringify({
      format: "postcards",
      schemaVersion: 1,
      exportedAt: new Date().toISOString(),
      visits: [mk("paris-fr", "Paris"), mk("lyon-fr", "Lyon")],
    });
    const result = importFile(text);
    expect(result.ok).toBe(true);
    if (result.ok) {
      expect(result.visits.map((v) => v.place.name)).toEqual(["Lyon"]);
      expect(result.warnings.length).toBeGreaterThan(0);
    }
  });

  it("accepts a legacy Place'Been file (format: placebeen) for backward compatibility", () => {
    const text = JSON.stringify({
      format: "placebeen", // pre-rename marker
      schemaVersion: 1,
      exportedAt: new Date().toISOString(),
      visits: [{ ...visit(), visitId: "legacy-1" }],
    });
    const result = importFile(text);
    expect(result.ok).toBe(true);
    if (result.ok) expect(result.visits).toHaveLength(1);
  });

  it("accepts a non-UUID, hand-written visit id (portable/AI-friendly file)", () => {
    const text = JSON.stringify({
      format: "postcards",
      schemaVersion: 1,
      exportedAt: new Date().toISOString(),
      visits: [{ ...visit(), visitId: "00000000-0000-0000-0000-000000000001" }],
    });
    const result = importFile(text);
    expect(result.ok).toBe(true);
    if (result.ok) expect(result.visits[0]!.visitId).toBe("00000000-0000-0000-0000-000000000001");
  });

  it("keeps formula-like content in notes as inert text", () => {
    const text = JSON.stringify({
      format: "postcards",
      schemaVersion: 1,
      exportedAt: new Date().toISOString(),
      visits: [
        {
          visitId: crypto.randomUUID(),
          place: { kind: "city", id: "paris-fr", name: "Paris", countryId: "FR" },
          date: null,
          note: "=IMPORTXML(evil)",
          status: "visited" as const,
          favorite: false,
          addedAt: new Date().toISOString(),
        },
      ],
    });
    const result = importFile(text);
    expect(result.ok).toBe(true);
    if (result.ok) expect(result.visits[0]!.note).toBe("=IMPORTXML(evil)");
  });
});

describe("postcard tags", () => {
  // A composer that stored tags as typed could save one that sanitizes to nothing
  // (a lone bidi mark or control character); the file would then fail its own validation.
  const story = (tags: string[]): Story => ({
    storyId: "s1",
    date: "2026-05-02",
    title: "Lyon",
    text: "",
    tags,
    addedAt: "2026-05-02T10:00:00.000Z",
  });

  it("still exports and syncs a postcard holding a tag that sanitizes away, without that tag", () => {
    const result = importFile(serializeFile([], [], [story(["sunny", "\u0000", "\u202e"])]));
    expect(result.ok).toBe(true);
    if (result.ok) expect(result.stories[0]!.tags).toEqual(["sunny"]);
  });

  it("drops the tags key when no tag survives", () => {
    const result = importFile(serializeFile([], [], [story(["\u202e"])]));
    expect(result.ok).toBe(true);
    if (result.ok) expect("tags" in result.stories[0]!).toBe(false);
  });
});
