import { create } from "zustand";
import { backfillUpdatedAt, isCalendarDay, stampDeletion, stampNow } from "../schema/helpers";
import type { Photo, PlaceRef, Story } from "../schema/models";
import * as db from "../db/storiesDb";
import * as visitsDb from "../db/visitsDb";
import { stampPlaceCoords } from "../reference/placeCoords";
import { uuid } from "./uuid";
import { revertRecords, writeOrRevert, type RecordChange } from "./writeOrRevert";

/** Now, as the ISO stamp written to `updatedAt` on every mutating path (spec 013). */

/** Journal order: newest story date first (ties broken by newest addedAt). */
export function sortStories(stories: Story[]): Story[] {
  return [...stories].sort(
    (a, b) => b.date.localeCompare(a.date) || b.addedAt.localeCompare(a.addedAt),
  );
}

interface StoriesState {
  stories: Story[];
  loaded: boolean;
  load: () => Promise<void>;
  // Each write below resolves to false, an add to null, when the device refused
  // it: writeOrRevert has then put the list back and shown why. A call with
  // nothing to write resolves to true.
  addStory: (input: {
    /** Optional primary place (v13): a postcard can be place-less. */
    place?: PlaceRef | null;
    /** Additional ordered places beyond the primary. */
    extraPlaces?: PlaceRef[];
    date: string;
    /** Optional range end day (> date). */
    endDate?: string;
    title: string;
    text: string;
    photos?: Photo[];
    /** Optional folder label (e.g. "Japan 2024"); omitted when empty. */
    folder?: string | null;
    /** Personal mood/weather/free tags; omitted when empty. */
    tags?: string[];
    /** Optional link to a reconstructed trip; omitted when empty. */
    tripId?: string;
  }) => Promise<Story | null>;
  updateStory: (
    storyId: string,
    changes: Partial<
      Pick<
        Story,
        "place" | "extraPlaces" | "date" | "endDate" | "title" | "text" | "photos" | "folder" | "tags" | "tripId"
      >
    >,
  ) => Promise<boolean>;
  removeStory: (storyId: string) => Promise<boolean>;
  /** Put ONE story back (the undo of a delete or an edit): upsert by storyId. */
  restoreStory: (story: Story) => Promise<boolean>;
}

export const useStories = create<StoriesState>((set, get) => ({
  stories: [],
  loaded: false,
  async load() {
    // Backfill `updatedAt` from `addedAt` for stories made before sync existed.
    const stories = sortStories(
      (await visitsDb.loadOrEmpty(db.getAllStories)).map(backfillUpdatedAt),
    );
    set({ stories, loaded: true });
  },
  async addStory({ place = null, extraPlaces, date, endDate, title, text, photos = [], folder = null, tags, tripId }) {
    // A story's day is required and the file schema refuses anything but a real
    // YYYY-MM-DD, so an empty or bad one is an error here rather than a story that
    // fails every export. A bad `endDate` is optional, so it is just left out below.
    if (!isCalendarDay(date)) throw new Error(`addStory: "${date}" is not a calendar day`);
    const at = new Date().toISOString();
    // Stamp coordinates from the in-memory gazetteer so a published journey can
    // plot each place without it (the site is self-contained; the bundle is only
    // the top-10k cities). See stampPlaceCoords. A place-less postcard skips this.
    const stampedPlace = place ? stampPlaceCoords(place) : undefined;
    const stampedExtras = extraPlaces?.length ? extraPlaces.map(stampPlaceCoords) : undefined;
    const cleanTags = tags?.map((t) => t.trim()).filter(Boolean);
    const story: Story = {
      storyId: uuid(),
      // Every optional key is carried ONLY when set — never persist an empty/undefined
      // key (mirrors the schema's optional fields and how a trip's `name` is stored),
      // so older-shaped records and exports stay lean and byte-identical.
      ...(stampedPlace ? { place: stampedPlace } : {}),
      ...(stampedExtras ? { extraPlaces: stampedExtras } : {}),
      date,
      ...(endDate && isCalendarDay(endDate) && endDate > date ? { endDate } : {}),
      title,
      text,
      ...(folder && folder.trim() ? { folder: folder.trim() } : {}),
      ...(photos.length ? { photos } : {}),
      ...(cleanTags && cleanTags.length ? { tags: cleanTags } : {}),
      ...(tripId ? { tripId } : {}),
      addedAt: at,
      updatedAt: at,
    };
    set({ stories: sortStories([...get().stories, story]) });
    const saved = await writeOrRevertStories(() => db.putStory(story), [{ after: story }]);
    return saved ? story : null;
  },
  async updateStory(storyId, changes) {
    const existing = get().stories.find((s) => s.storyId === storyId);
    if (!existing) return true;
    // Stamp coordinates on any place that changed (primary and/or extras).
    if (changes.place) changes = { ...changes, place: stampPlaceCoords(changes.place) };
    if (changes.extraPlaces)
      changes = { ...changes, extraPlaces: changes.extraPlaces.map(stampPlaceCoords) };
    // A day the file schema refuses keeps the stored one. `date` is required, so an
    // empty one keeps it too; an empty or absent `endDate` still clears the range
    // (the cleanup below drops it, as it does one not after `date`).
    if (changes.date !== undefined && !isCalendarDay(changes.date)) changes = { ...changes, date: existing.date };
    if (changes.endDate && !isCalendarDay(changes.endDate)) changes = { ...changes, endDate: existing.endDate };
    const updated: Story = { ...existing, ...changes, updatedAt: stampNow() };
    // Drop any optional key that was cleared, so we never persist an empty value
    // (the schema forbids empty folder/tags and never injects an unset key).
    if ("place" in changes && !changes.place) delete updated.place;
    if (!updated.extraPlaces?.length) delete updated.extraPlaces;
    if ("folder" in changes) {
      const f = changes.folder?.trim();
      if (f) updated.folder = f;
      else delete updated.folder;
    }
    if (!updated.photos?.length) delete updated.photos;
    if (!updated.tags?.length) delete updated.tags;
    if (!(updated.endDate && updated.endDate > updated.date)) delete updated.endDate;
    if (!updated.tripId) delete updated.tripId;
    set({ stories: sortStories(get().stories.map((s) => (s.storyId === storyId ? updated : s))) });
    return writeOrRevertStories(() => db.putStory(updated), [{ before: existing, after: updated }]);
  },
  async removeStory(storyId) {
    const gone = get().stories.find((s) => s.storyId === storyId);
    set({ stories: get().stories.filter((s) => s.storyId !== storyId) });
    const deleted = await writeOrRevertStories(() => db.deleteStory(storyId), [{ before: gone }]);
    if (!deleted) return false;
    // Tombstone the deletion so it propagates on sync (spec 013, FR-009). The
    // story is off the disk by now, so the removal holds until the next sync,
    // which finds no tombstone and takes the story back from the synced copy,
    // which still holds it. A refused tombstone shows no toast, which would replace the
    // screen's Removed toast and its Undo.
    await visitsDb.putTombstone("story", storyId, stampDeletion(gone)).catch(() => {});
    return true;
  },
  async restoreStory(story) {
    // Bump `updatedAt` so the restored story wins on the next merge, over its own
    // tombstone or over the undone edit a sync already pushed, and clear that
    // tombstone so the restore is clean (mirrors useVisits.restoreVisit).
    const restored: Story = { ...story, updatedAt: stampNow() };
    const previous = get().stories.find((s) => s.storyId === restored.storyId);
    const rest = get().stories.filter((s) => s.storyId !== restored.storyId);
    set({ stories: sortStories([...rest, restored]) });
    const put = await writeOrRevertStories(
      () => db.putStory(restored),
      [{ before: previous, after: restored }],
    );
    if (!put) return false;
    // The story is on the disk by now, newer than its tombstone, so a failed
    // tombstone delete puts nothing back; the toast still shows.
    return writeOrRevert(
      () => visitsDb.deleteTombstone("story", restored.storyId),
      () => {},
    );
  },
}));

/** Run a stories write; if it fails, put back the stories `changes` names as
 *  they were before the change, sorted back into journal order (see writeOrRevert). */
function writeOrRevertStories(
  write: () => Promise<unknown>,
  changes: RecordChange<Story>[],
): Promise<boolean> {
  return writeOrRevert(write, () =>
    useStories.setState({
      stories: sortStories(revertRecords(useStories.getState().stories, (s) => s.storyId, changes)),
    }),
  );
}
