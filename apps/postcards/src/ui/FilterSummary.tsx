import { useFilters, currentFilters, type FilterState } from "../lib/store/useFilters";
import { activeChips } from "../features/filter/applyFilters";
import { getReferenceData } from "../lib/reference/referenceData";
import { useT } from "../lib/i18n";

/**
 * The compact active-filter summary (spec 016 US2). One removable chip per
 * non-default dimension, plus a Clear all. Reads the shared `useFilters` store
 * so it always mirrors what the panel and the lists are doing; renders nothing
 * when no filter is active. Each chip's ✕ resets exactly its own dimension.
 *
 * `exclude` drops chips a given screen doesn't act on (Places owns status via its
 * tabs and has no map mode, so it excludes those), keeping the summary honest.
 */
export function FilterSummary({
  exclude = [],
  onClearAll,
}: {
  exclude?: (keyof FilterState)[];
  /** Clear all also resets the host's own axes (Places' kind and status chips). */
  onClearAll?: () => void;
}) {
  const t = useT();
  const f = useFilters();
  const state = currentFilters(f);
  const chips = activeChips(state, t, getReferenceData()).filter((c) => !exclude.includes(c.field));
  if (chips.length === 0) return null;
  return (
    <div className="filter-summary" role="group" aria-label={t("filter.summaryAria")}>
      {chips.map((chip) => (
        <FilterChip
          key={String(chip.field)}
          label={chip.label}
          onClear={() => f.clearField(chip.field)}
        />
      ))}
      <button
        type="button"
        className="link filter-summary-clear"
        title={t("filter.clearAll")}
        onClick={() => {
          f.clearAll();
          onClearAll?.();
        }}
      >
        {t("filter.clearAll")}
      </button>
    </div>
  );
}

/** One removable chip: its label, and a ✕ that resets what it names. */
export function FilterChip({ label, onClear }: { label: string; onClear: () => void }) {
  const t = useT();
  return (
    <span className="filter-chip">
      <span className="filter-chip-label">{label}</span>
      <button
        type="button"
        className="filter-chip-x"
        aria-label={t("filter.removeAria", { label })}
        title={t("filter.removeAria", { label })}
        onClick={onClear}
      >
        ✕
      </button>
    </span>
  );
}
