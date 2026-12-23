import type { ReferenceData } from "../../lib/reference/types";
import type { PlaceRef, Visit } from "../../lib/schema/models";
import { coordsOf } from "../travel/distance";

export const PLACES_CSV_FILENAME = "places.csv";

/** Where a place sits on the map: the reference data's coordinate, else the one
 *  saved on the record. A place the loaded data lacks keeps the coordinate it
 *  was marked with. A country has no reference coordinate. The export writes
 *  this coordinate and importCsv looks a re-imported row up by it. */
export function coordOf(ref: ReferenceData, place: PlaceRef): { lat: number; lon: number } | null {
  const { lat, lon } = place;
  return coordsOf(place, ref) ?? (lat != null && lon != null ? { lat, lon } : null);
}

/** Quote a CSV string field (doubling any embedded quote). A field a spreadsheet
 *  would run as a formula (leading = + - @, tab or CR) gets a leading apostrophe,
 *  which spreadsheets show as text; importCsv drops it again on the way back in. */
function q(s: string): string {
  const inert = /^[=+\-@\t\r]/.test(s) ? `'${s}` : s;
  return `"${inert.replace(/"/g, '""')}"`;
}

/**
 * Serialize visits to the app's own places CSV — the exact shape importCsv
 * reads back (`lat;lon;country;city;been`), so places round-trip losslessly.
 * `been` carries the state as comma tags: visited→`been`, wishlist→`want`, plus
 * `fave` when starred. Semicolon-delimited precisely so those commas survive.
 * Country-kind records are skipped (country coverage is derived from the places
 * inside, so a bare country has nothing to place on a map).
 */
export function serializePlacesCsv(visits: Visit[], ref: ReferenceData): string {
  // `date` is the last column so old importers (which read the first five) still
  // round-trip; the app's own importer reads it back to preserve when you were there.
  const rows = ["lat;lon;country;city;been;date"];
  for (const v of visits) {
    if (v.place.kind === "country") continue;
    const coord = coordOf(ref, v.place);
    const tags = [v.status === "visited" ? "been" : "want"];
    if (v.favorite) tags.push("fave");
    rows.push(
      [
        coord ? String(coord.lat) : "",
        coord ? String(coord.lon) : "",
        q(v.place.countryId.toLowerCase()),
        q(v.place.name),
        q(tags.join(",")),
        v.date ?? "",
      ].join(";"),
    );
  }
  return rows.join("\n") + "\n";
}
