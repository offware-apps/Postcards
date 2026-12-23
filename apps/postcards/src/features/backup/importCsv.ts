import type { ReferenceData } from "../../lib/reference/types";
import { PlaceRefSchema, type PlaceRef, type Visit } from "../../lib/schema/models";
import { isCalendarDate } from "../../lib/schema/helpers";
import { haversineKm } from "../travel/distance";
import { coordOf } from "./exportCsv";

/**
 * One place resolved from a delimited (CSV/TSV) row: a PlaceRef plus the state
 * to log it in. Pure data — the store turns these into Visit records (assigning
 * ids/timestamps), so parsing stays deterministic and unit-testable.
 */
export interface ImportedPlace {
  place: PlaceRef;
  status: Visit["status"];
  favorite: boolean;
  date: string | null;
}

export interface CsvImportResult {
  places: ImportedPlace[];
  total: number;
  skipped: number;
}

/** Match-fold: the combining accents block (U+0300 to U+036F, what the NFD split
 *  leaves of é, ñ, ü, ή, й) off, lowercased, anything but a letter, a mark or a
 *  digit of any script → spaces, collapsed. Looser than the gazetteer's search
 *  fold so "Xi'an"/"Xi’an", "Köln"/"Koln" and "San-Sebastian"/"San Sebastián"
 *  match the same city. A mark outside that block stays, as a Japanese voicing
 *  mark or a Thai tone or vowel sign tells names apart. */
function matchKey(s: string): string {
  return s
    .normalize("NFD")
    .replace(/[\u0300-\u036f]/g, "")
    .toLowerCase()
    .replace(/[^\p{L}\p{M}\p{N}]+/gu, " ")
    .trim();
}

/** The fold two names of one place share. A name with no letter, mark or digit
 *  ("★") folds to nothing, so it stands as it is. */
function nameKey(s: string): string {
  return matchKey(s) || s;
}

/** A short, stable, id-safe slug for a custom place (so re-import upserts it). */
function slug(s: string, max = 48): string {
  return matchKey(s).replace(/\s+/g, "-").slice(0, max) || "place";
}

/**
 * Split one delimited line into fields, honouring "quoted" fields (which may
 * contain the delimiter, e.g. a "been,want" tag list inside a comma file).
 * Minimal RFC-4180-ish: doubled quotes inside a quoted field are a literal quote.
 */
function splitLine(line: string, delim: string): string[] {
  const out: string[] = [];
  let field = "";
  let inQuotes = false;
  for (let i = 0; i < line.length; i++) {
    const ch = line[i]!;
    if (inQuotes) {
      if (ch === '"') {
        if (line[i + 1] === '"') {
          field += '"';
          i++;
        } else inQuotes = false;
      } else field += ch;
    } else if (ch === '"') {
      inQuotes = true;
    } else if (ch === delim) {
      out.push(field);
      field = "";
    } else field += ch;
  }
  out.push(field);
  return out.map((f) => f.trim());
}

/** Header aliases → our canonical column names. */
const COLUMN_ALIASES: Record<string, "lat" | "lon" | "country" | "name" | "status" | "date"> = {
  lat: "lat", latitude: "lat",
  lon: "lon", lng: "lon", long: "lon", longitude: "lon",
  country: "country", cc: "country", iso: "country", iso2: "country", countrycode: "country",
  city: "name", name: "name", place: "name", town: "name",
  been: "status", status: "status", tags: "status", visited: "status", state: "status",
  date: "date", when: "date", visitedon: "date", day: "date",
};

/**
 * Parse a places CSV/TSV into ImportedPlaces. Understands the app's own export
 * shape (`lat;lon;country;city;been`) and reasonable variants: `;`, `,` or tab
 * delimited; flexible column order and header names; a "been"/"status" column
 * whose comma-separated tags map to state — `been` → visited, `want` →
 * wishlist, `fave`/`fav` → favorite (been wins over want). Each row resolves to
 * a real gazetteer city (name + country, nearest coordinate) so it counts in
 * stats and links to a city page; unmatched rows become a custom point that
 * still shows on the map and collects its country's flag. Inert: only plain
 * fields are read; nothing is executed. Rows without a usable place are skipped.
 * A row with coordinates naming the same place as one of `existing` (same
 * folded name and country, and within SAME_PLACE_KM; the nearest wins) resolves
 * to that visit's own place (a custom pin comes back moved to the row's
 * coordinates, any other place as it is), so re-importing the app's own export,
 * which carries no kind or id, updates the airports, monuments, stations and
 * custom pins it came from.
 */
export function parsePlacesCsv(
  text: string,
  ref: ReferenceData,
  existing: Visit[] = [],
): CsvImportResult {
  const lines = text.split(/\r\n?|\n/).filter((l) => l.trim().length > 0);
  if (lines.length < 2) return { places: [], total: 0, skipped: 0 };

  // Delimiter: the header's most frequent of ; \t , (semicolons first — the
  // app's own export uses ; precisely so "been,want" tags keep their commas).
  const header = lines[0]!;
  const delim =
    header.includes(";") ? ";" : header.includes("\t") ? "\t" : ",";
  const cols = splitLine(header, delim).map((h) => matchKey(h).replace(/\s+/g, ""));
  const idx: Partial<Record<"lat" | "lon" | "country" | "name" | "status" | "date", number>> = {};
  cols.forEach((c, i) => {
    const key = COLUMN_ALIASES[c];
    if (key && idx[key] === undefined) idx[key] = i;
  });
  if (idx.name === undefined || idx.country === undefined) {
    return { places: [], total: lines.length - 1, skipped: lines.length - 1 };
  }

  const index = indexExisting(ref, existing);
  // Where each custom pin sits, by place id: the stored ones, then the file's.
  const pins = new Map<string, { lat: number; lon: number }>();
  const addPin = ({ kind, id, lat, lon }: PlaceRef) => {
    if (kind === "custom" && lat != null && lon != null) pins.set(id, { lat, lon });
  };
  for (const v of existing) addPin(v.place);
  const places: ImportedPlace[] = [];
  let skipped = 0;
  for (let r = 1; r < lines.length; r++) {
    const f = splitLine(lines[r]!, delim);
    // Our export writes a formula-like name as '=… so spreadsheets keep it inert;
    // drop that apostrophe so the name round-trips as it was.
    const name = (f[idx.name] ?? "").trim().replace(/^'(?=[=+\-@])/, "");
    const cc = (f[idx.country] ?? "").trim().toUpperCase();
    if (!name || !/^[A-Z]{2}$/.test(cc) || !ref.countryByIso2(cc)) {
      skipped++;
      continue;
    }
    // An empty cell is "no coordinate" (Number("") would read it as 0).
    const coord = (i: number | undefined) => (i !== undefined && f[i] ? Number(f[i]) : NaN);
    const lat = coord(idx.lat);
    const lon = coord(idx.lon);
    const hasCoord = Number.isFinite(lat) && Number.isFinite(lon);

    // State from the tag column (default: visited when there is no such column).
    const tags = (idx.status !== undefined ? f[idx.status] ?? "" : "been")
      .toLowerCase()
      .split(/[,|/]/)
      .map((t) => t.trim());
    const status: Visit["status"] = tags.includes("been")
      ? "visited"
      : tags.includes("want") || tags.includes("wishlist")
        ? "wishlist"
        : "visited";
    const favorite = tags.some((t) => t === "fave" || t === "fav" || t === "favorite" || t === "star");

    // Preserve the visit date when the file carries one (our export does); accept
    // only a real ISO calendar day so nothing odd slips into the record.
    const rawDate = idx.date !== undefined ? (f[idx.date] ?? "").trim().slice(0, 10) : "";
    const date = /^\d{4}-\d{2}-\d{2}$/.test(rawDate) && isCalendarDate(rawDate) ? rawDate : null;

    // Hold each row to the portable file's own rules (coordinates in range, a
    // bounded name): one bad row stored as-is would make every later export,
    // backup and sync fail validation. Such a row is skipped and counted.
    // A row with coordinates first tries the existing visits (a row with none
    // cannot be placed against them).
    const place = PlaceRefSchema.safeParse(
      (hasCoord ? existingPlace(index, name, cc, lat, lon) : null) ??
        resolvePlace(ref, pins, name, cc, hasCoord ? lat : null, hasCoord ? lon : null),
    );
    if (!place.success) {
      skipped++;
      continue;
    }
    addPin(place.data);
    places.push({ place: place.data, status, favorite, date });
  }
  return { places, total: lines.length - 1, skipped };
}

/** How close, in km, a row must sit to an existing visit of the same name to be
 *  that place. The export writes the visit's own coordinate, so its row sits on
 *  it, give or take a spreadsheet's rounding to three decimals; a town 0.4 km
 *  from a station of its name, or a second "Beach" pin further along the shore,
 *  is then another place. */
const SAME_PLACE_KM = 0.1;

/** An existing visit's place and where it is. */
interface LocatedPlace {
  place: PlaceRef;
  at: { lat: number; lon: number };
}

/** The existing visits that have a coordinate, grouped by country and folded
 *  name, so each row looks up its candidates instead of scanning every visit.
 *  A visit's coordinate is the one the export writes for it: the reference
 *  data's, else the one saved on the record. A visit with no coordinate is left
 *  out. */
function indexExisting(ref: ReferenceData, existing: Visit[]): Map<string, LocatedPlace[]> {
  const index = new Map<string, LocatedPlace[]>();
  for (const v of existing) {
    const at = coordOf(ref, v.place);
    if (!at) continue;
    const key = `${v.place.countryId}|${nameKey(v.place.name)}`;
    const group = index.get(key);
    if (group) group.push({ place: v.place, at });
    else index.set(key, [{ place: v.place, at }]);
  }
  return index;
}

/** The place of the nearest indexed visit that lies within SAME_PLACE_KM of the
 *  row, else null. A custom pin comes back moved to the row's coordinates. */
function existingPlace(
  index: Map<string, LocatedPlace[]>,
  name: string,
  cc: string,
  lat: number,
  lon: number,
): PlaceRef | null {
  let best: PlaceRef | null = null;
  let bestKm = Infinity;
  for (const c of index.get(`${cc}|${nameKey(name)}`) ?? []) {
    const km = haversineKm({ lat, lon }, c.at);
    if (km <= SAME_PLACE_KM && km <= bestKm) {
      bestKm = km;
      best = c.place;
    }
  }
  // A custom pin has no reference entry, so the row's coordinate corrects it;
  // a place with a reference entry keeps the coordinate it has.
  return best?.kind === "custom" ? { ...best, lat, lon } : best;
}

/** Resolve a row to a gazetteer city (exact folded name in that country,
 *  nearest coordinate within 120 km) or, failing that, a stable custom point,
 *  its id made of the name, and of the coordinate too when one of `pins` further
 *  than SAME_PLACE_KM away already has that id. */
function resolvePlace(
  ref: ReferenceData,
  pins: Map<string, { lat: number; lon: number }>,
  name: string,
  cc: string,
  lat: number | null,
  lon: number | null,
): PlaceRef {
  const key = matchKey(name);
  const named = ref.citiesOf(cc).filter((c) => matchKey(c.name) === key);
  if (named.length) {
    let best = named[0]!;
    if (lat != null && lon != null && named.length > 1) {
      let bestKm = Infinity;
      for (const c of named) {
        const km = haversineKm({ lat, lon }, { lat: c.lat, lon: c.lon });
        if (km < bestKm) {
          bestKm = km;
          best = c;
        }
      }
    }
    // With coordinates, only accept a same-name city that's actually near (a
    // homonym in the same country far away is a different place → custom).
    if (lat == null || lon == null || haversineKm({ lat, lon }, { lat: best.lat, lon: best.lon }) <= 120) {
      return { kind: "city", id: best.id, name: best.name, countryId: cc };
    }
  }
  const place: PlaceRef = { kind: "custom", id: `csv:${cc}:${slug(name)}`, name, countryId: cc };
  if (lat != null && lon != null) {
    place.lat = lat;
    place.lon = lon;
    const taken = pins.get(place.id);
    if (taken && haversineKm({ lat, lon }, taken) > SAME_PLACE_KM) {
      // 4 decimals are about 10 m; the name is cut so the id fits its 64 characters.
      place.id = `csv:${cc}:${slug(name, 38)}:${lat.toFixed(4)},${lon.toFixed(4)}`;
    }
  }
  return place;
}
