"use client";

import {
  createContext, useContext, useEffect, useOptimistic, useState, useTransition,
  type FormEvent, type ReactNode,
} from "react";
import { useRouter } from "next/navigation";
import { Dropdown, OptionItem, pillClass } from "@/app/Dropdown";
import { Sheet } from "@/app/Sheet";
import { FILTER_CLEAR_CLASS, FilterGroup, filtersButtonClass, selectionSummary } from "@/app/FilterGroup";
import { RetailerName } from "@/app/RetailerName";
import { SetSymbol } from "@/app/SetSymbol";
import { setCookie, ONE_YEAR_SECONDS } from "@/lib/utils";
import { StoreIcon } from "./StoreIcon";
import {
  SEALED_EDITIONS, SEALED_EDITION_LABELS, SEALED_LANGUAGES, SEALED_SIDEBAR_COOKIE, SEALED_SORTS, SEALED_SORT_LABELS,
  SEALED_STATES, activeSealedFilterCount, clearSealedFilters, parseSealedPrice, sealedHref, sealedPriceSummary,
  toggleSealedFilter, type SealedOptions, type SealedState,
} from "./params";

type Choice = { value: string; label: string; labelNode?: ReactNode };

/** Long lists show this many options before "Show more", and get a search box. */
const COLLAPSED_LIMIT = 10;

const INPUT_CLASS = "w-full min-w-0 rounded-lg border border-subtle bg-muted px-2.5 py-2 text-xs text-cream placeholder:text-cream-dim/40 focus:border-accent focus:outline-none lg:py-1";

const STATE_CHOICES: Choice[] = SEALED_STATES.map((state) => ({ value: state, label: state }));
const LANGUAGE_CHOICES: Choice[] = SEALED_LANGUAGES.map((language) => ({ value: language, label: language }));
const EDITION_CHOICES: Choice[] = SEALED_EDITIONS.map((edition) => ({ value: edition, label: SEALED_EDITION_LABELS[edition] }));

type SealedNav = { state: SealedState; navigate: (next: SealedState) => void; pending: boolean };

const SealedNavContext = createContext<SealedNav | null>(null);
/** Desktop sidebar visibility, for the result grid's column count. */
const SidebarContext = createContext(true);

/**
 * The URL is the filter state, so navigating is a router push. `state` is optimistic
 * while the server renders: controls reflect a click immediately instead of waiting.
 */
function SealedNavProvider({ state, children }: { state: SealedState; children: ReactNode }) {
  const router = useRouter();
  const [pending, startTransition] = useTransition();
  const [optimistic, setOptimistic] = useOptimistic(state);

  function navigate(next: SealedState) {
    startTransition(() => {
      setOptimistic(next);
      router.push(sealedHref(next), { scroll: false });
    });
  }

  return <SealedNavContext.Provider value={{ state: optimistic, navigate, pending }}>{children}</SealedNavContext.Provider>;
}

function useSealedNav(): SealedNav {
  const context = useContext(SealedNavContext);
  if (!context) throw new Error("useSealedNav must be used inside SealedBrowser");
  return context;
}

function SearchBox() {
  const { state, navigate } = useSealedNav();
  const [query, setQuery] = useState(state.q);

  useEffect(() => {
    setQuery(state.q);
  }, [state.q]);

  function submit(event: FormEvent) {
    event.preventDefault();
    const q = query.trim();
    if (q === state.q && state.page === 1) return;
    navigate({ ...state, q, page: 1 });
  }

  function clear() {
    setQuery("");
    if (state.q || state.page > 1) navigate({ ...state, q: "", page: 1 });
  }

  return (
    <form onSubmit={submit} role="search" action="/sealed" method="get" className="relative min-w-0 lg:max-w-sm lg:flex-1">
      <input
        type="text"
        name="q"
        value={query}
        onChange={(event) => setQuery(event.target.value)}
        autoComplete="off"
        enterKeyHint="search"
        aria-label="Search sealed products"
        placeholder="Search sealed products…"
        className="h-10 w-full rounded-lg border border-subtle bg-muted pl-3 pr-16 text-sm text-cream placeholder:text-cream-dim/40 focus:border-accent focus:outline-none focus:ring-1 focus:ring-accent"
      />
      {query && (
        <button
          type="button"
          onClick={clear}
          aria-label="Clear search"
          title="Clear search"
          className="absolute right-9 top-1/2 flex h-7 w-7 -translate-y-1/2 items-center justify-center rounded-md text-base leading-none text-cream-dim/50 transition-colors hover:bg-surface hover:text-cream"
        >
          ×
        </button>
      )}
      <button
        type="submit"
        aria-label="Search"
        title="Search"
        className="absolute right-1.5 top-1/2 flex h-7 w-7 -translate-y-1/2 items-center justify-center rounded-md text-sm text-cream-dim/50 transition-colors hover:bg-surface hover:text-cream"
      >
        →
      </button>
    </form>
  );
}

function ClearFiltersButton() {
  const { state, navigate } = useSealedNav();
  if (activeSealedFilterCount(state) === 0) return null;
  return (
    <button type="button" onClick={() => navigate(clearSealedFilters(state))} className={FILTER_CLEAR_CLASS}>
      Clear
    </button>
  );
}

function AvailabilityGroup({ folded }: { folded: boolean }) {
  const { state, navigate } = useSealedNav();
  const active = (state.available === "0" ? 1 : 0) + (state.preorder === "exclude" ? 1 : 0);
  const summary = [state.available === "1" ? "Available" : "All products", state.preorder === "exclude" ? "no preorders" : null]
    .filter(Boolean)
    .join(" · ");

  return (
    <FilterGroup
      title="Availability"
      active={active}
      summary={folded ? summary : undefined}
      info="Products with no in-stock offer are hidden under “Available only”. Preorders are included unless unticked — only listings identified as preorders can be left out."
      defaultOpen={!folded}
      openIfActive={!folded}
    >
      <OptionItem
        type="radio"
        label="Available only"
        checked={state.available === "1"}
        onClick={() => navigate({ ...state, available: "1", page: 1 })}
      />
      <OptionItem
        type="radio"
        label="All products"
        checked={state.available === "0"}
        onClick={() => navigate({ ...state, available: "0", page: 1 })}
      />
      <div className="mx-3 my-1 border-t border-subtle/60" />
      <OptionItem
        type="check"
        label="Include preorders"
        checked={state.preorder === "include"}
        onClick={() => navigate({ ...state, preorder: state.preorder === "include" ? "exclude" : "include", page: 1 })}
      />
    </FilterGroup>
  );
}

function PriceGroup({ folded }: { folded: boolean }) {
  const { state, navigate } = useSealedNav();
  const [min, setMin] = useState(state.min !== null ? String(state.min) : "");
  const [max, setMax] = useState(state.max !== null ? String(state.max) : "");
  const active = state.min !== null || state.max !== null;

  function apply(event: FormEvent) {
    event.preventDefault();
    navigate({ ...state, page: 1, min: parseSealedPrice(min), max: parseSealedPrice(max) });
  }

  return (
    <FilterGroup
      title="Price"
      active={active ? 1 : 0}
      summary={folded ? sealedPriceSummary(state.min, state.max) : undefined}
      defaultOpen={false}
      openIfActive={!folded}
    >
      <form onSubmit={apply} className="flex items-center gap-1.5 px-3">
        <input
          type="number"
          inputMode="decimal"
          min={0}
          step="0.01"
          value={min}
          onChange={(event) => setMin(event.target.value)}
          placeholder="Min $"
          aria-label="Minimum price"
          className={INPUT_CLASS}
        />
        <span className="text-xs text-cream-dim/40">–</span>
        <input
          type="number"
          inputMode="decimal"
          min={0}
          step="0.01"
          value={max}
          onChange={(event) => setMax(event.target.value)}
          placeholder="Max $"
          aria-label="Maximum price"
          className={INPUT_CLASS}
        />
        <button type="submit" className={pillClass(false, "rounded-lg")}>Go</button>
      </form>
    </FilterGroup>
  );
}

function MultiChoiceGroup({
  title, anyLabel, choices, values, onToggle, folded, info, searchPlaceholder,
}: {
  title: string;
  anyLabel: string;
  choices: Choice[];
  values: string[];
  onToggle: (value: string) => void;
  folded: boolean;
  info?: string;
  searchPlaceholder?: string;
}) {
  const [expanded, setExpanded] = useState(false);
  const [search, setSearch] = useState("");
  const searchable = choices.length > COLLAPSED_LIMIT;
  const needle = search.trim().toLowerCase();
  const selectedLabels = choices.filter((option) => values.includes(option.value)).map((option) => option.label);
  const summary = values.length === 0
    ? anyLabel
    : selectedLabels.length === 0
      ? `${values.length} selected`
      : selectionSummary(selectedLabels);
  // Match the value too, so a set code finds its row. Ticked options stay visible
  // whatever is typed, so a search never hides what is filtering.
  const matches = needle
    ? choices.filter((option) =>
        values.includes(option.value) ||
        option.value.toLowerCase().includes(needle) ||
        option.label.toLowerCase().includes(needle))
    : choices;
  const visible = needle || expanded
    ? matches
    : matches.filter((option, index) => index < COLLAPSED_LIMIT || values.includes(option.value));

  return (
    <FilterGroup
      title={title}
      active={values.length}
      summary={folded ? summary : undefined}
      info={info}
      defaultOpen={!folded}
      openIfActive={!folded}
    >
      {searchable && (
        <div className="px-3 pb-1.5">
          <input
            type="search"
            value={search}
            onChange={(event) => setSearch(event.target.value)}
            placeholder={searchPlaceholder ?? `Search ${title.toLowerCase()}…`}
            aria-label={`Search ${title.toLowerCase()}`}
            className={INPUT_CLASS}
          />
        </div>
      )}
      {visible.map((option) => (
        <OptionItem
          key={option.value}
          type="check"
          label={option.label}
          labelNode={option.labelNode}
          checked={values.includes(option.value)}
          onClick={() => onToggle(option.value)}
        />
      ))}
      {needle && matches.length === 0 && <p className="px-3 py-1 text-xs text-cream-dim/50">No matches</p>}
      {!needle && choices.length > COLLAPSED_LIMIT && (expanded || visible.length < choices.length) && (
        <button
          type="button"
          onClick={() => setExpanded(!expanded)}
          className="px-3 pt-1 pb-0.5 text-xs text-accent-light transition-colors hover:text-cream"
        >
          {expanded ? "Show less" : `Show ${choices.length - visible.length} more`}
        </button>
      )}
    </FilterGroup>
  );
}
/** The sidebar and the phone drawer's content — framed only in the sidebar. */
function FilterPanel({ options, folded }: { options: SealedOptions; folded: boolean }) {
  const { state, navigate } = useSealedNav();

  const setChoices: Choice[] = options.sets.map((set) => ({
    value: set.code,
    label: set.name,
    labelNode: (
      <span className="flex min-w-0 items-center gap-2">
        <SetSymbol setCode={set.code} setName={set.name} rarity="common" size={16} />
        <span className="min-w-0">{set.name}</span>
      </span>
    ),
  }));
  const storeChoices: Choice[] = options.stores.map((store) => ({
    value: store.id,
    label: store.label,
    labelNode: (
      <span className="flex min-w-0 items-center gap-2">
        <StoreIcon storeId={store.id} name={store.name} size={16} />
        <span className="min-w-0"><RetailerName label={store.label} /></span>
      </span>
    ),
  }));

  return (
    <div className={`flex flex-col divide-y divide-subtle/60 ${folded ? "" : "overflow-hidden rounded-lg border border-subtle bg-surface"}`}>
      <AvailabilityGroup folded={folded} />
      <MultiChoiceGroup
        title="Set" anyLabel="All sets" searchPlaceholder="Search sets…"
        choices={setChoices} values={state.filters.set} folded={folded}
        onToggle={(value) => navigate(toggleSealedFilter(state, "set", value))}
      />
      <MultiChoiceGroup
        title="Category" anyLabel="All categories"
        choices={options.categories} values={state.filters.category} folded={folded}
        onToggle={(value) => navigate(toggleSealedFilter(state, "category", value))}
      />
      <MultiChoiceGroup
        title="Subtype" anyLabel="All subtypes" searchPlaceholder="Search subtypes…"
        choices={options.subtypes} values={state.filters.subtype} folded={folded}
        onToggle={(value) => navigate(toggleSealedFilter(state, "subtype", value))}
      />
      <MultiChoiceGroup
        title="Retailer" anyLabel="All retailers" searchPlaceholder="Search retailers…"
        choices={storeChoices} values={state.filters.store} folded={folded}
        onToggle={(value) => navigate(toggleSealedFilter(state, "store", value))}
      />
      <MultiChoiceGroup
        title="State" anyLabel="All states"
        choices={STATE_CHOICES} values={state.filters.state} folded={folded}
        onToggle={(value) => navigate(toggleSealedFilter(state, "state", value))}
      />
      <PriceGroup key={`${state.min}:${state.max}`} folded={folded} />
      <MultiChoiceGroup
        title="Language" anyLabel="Any language"
        choices={LANGUAGE_CHOICES} values={state.filters.language} folded={folded}
        info="Only matches listings that explicitly name the language."
        onToggle={(value) => navigate(toggleSealedFilter(state, "language", value))}
      />
      <MultiChoiceGroup
        title="Edition" anyLabel="All editions"
        choices={EDITION_CHOICES} values={state.filters.edition} folded={folded}
        onToggle={(value) => navigate(toggleSealedFilter(state, "edition", value))}
      />
    </div>
  );
}

function Toolbar({ count, hasMore, onOpenFilters }: { count: number; hasMore: boolean; onOpenFilters: () => void }) {
  const { state, navigate } = useSealedNav();
  const activeCount = activeSealedFilterCount(state);
  const countLabel = `${count}${hasMore ? "+" : ""} ${hasMore || count !== 1 ? "products" : "product"}`;

  return (
    <div className="mb-4 flex flex-col gap-2 lg:flex-row lg:items-center">
      <SearchBox />
      {/* Phones: sticky under the scroll, so Filters and Sort stay reachable down a long list. */}
      <div className="sticky top-0 z-30 -mx-4 flex items-center gap-2 bg-bg/95 px-4 py-2 backdrop-blur lg:static lg:mx-0 lg:ml-auto lg:flex-none lg:bg-transparent lg:px-0 lg:py-0 lg:backdrop-blur-none">
        <button type="button" onClick={onOpenFilters} className={`lg:hidden ${filtersButtonClass(activeCount > 0)}`}>
          Filters{activeCount > 0 && ` (${activeCount})`}
        </button>
        <span className="mr-auto text-xs tabular-nums text-cream-dim lg:mr-1">{countLabel}</span>
        <Dropdown
          label={
            <>
              <span className="sm:hidden">Sort</span>
              <span className="hidden sm:inline">Sort: {SEALED_SORT_LABELS[state.sort]}</span>
            </>
          }
          active={state.sort !== "price"}
          align="right"
          closeOnSelect
          buttonClassName="h-9"
        >
          <div className="py-1">
            {SEALED_SORTS.map((sort) => (
              <OptionItem
                key={sort}
                label={SEALED_SORT_LABELS[sort]}
                checked={state.sort === sort}
                onClick={() => navigate({ ...state, sort, page: 1 })}
              />
            ))}
          </div>
        </Dropdown>
      </div>
    </div>
  );
}

function FilterDrawer({ open, onClose, options, count, hasMore }: {
  open: boolean;
  onClose: () => void;
  options: SealedOptions;
  count: number;
  hasMore: boolean;
}) {
  const { pending } = useSealedNav();
  return (
    <Sheet
      open={open}
      onClose={onClose}
      side="left"
      title="Filters"
      actions={<ClearFiltersButton />}
      className="lg:hidden"
      footer={
        <button
          onClick={onClose}
          className={`flex h-11 w-full items-center justify-center rounded-lg bg-cta font-medium text-cream transition-opacity ${pending ? "opacity-60" : ""}`}
        >
          {pending ? "Updating…" : `Show ${count}${hasMore ? "+" : ""} product${hasMore || count !== 1 ? "s" : ""}`}
        </button>
      }
    >
      <FilterPanel options={options} folded />
    </Sheet>
  );
}

function Browser({ options, count, hasMore, sidebarHidden, children }: {
  options: SealedOptions;
  count: number;
  hasMore: boolean;
  sidebarHidden: boolean;
  children: ReactNode;
}) {
  const { state, pending } = useSealedNav();
  const [sidebarOpen, setSidebarOpen] = useState(!sidebarHidden);
  const [drawerOpen, setDrawerOpen] = useState(false);
  const activeCount = activeSealedFilterCount(state);

  /** Desktop only — below lg the filters are always in the drawer. Remembered in a cookie. */
  function setSidebar(open: boolean) {
    setSidebarOpen(open);
    setCookie(SEALED_SIDEBAR_COOKIE, open ? "" : "hidden", open ? 0 : ONE_YEAR_SECONDS);
  }

  return (
    <div className="flex gap-5">
      {sidebarOpen ? (
        <aside className="hidden w-56 shrink-0 lg:block" aria-label="Filters">
          <div className="mb-1.5 flex items-center gap-1 pl-1">
            <h2 className="mr-auto text-xs font-medium uppercase tracking-wide text-cream-dim/60">Filters</h2>
            <ClearFiltersButton />
            <button
              onClick={() => setSidebar(false)}
              title="Hide filters"
              aria-label="Hide filters"
              className="rounded px-1.5 text-sm text-cream-dim/60 transition-colors hover:bg-muted/40 hover:text-cream"
            >
              «
            </button>
          </div>
          <FilterPanel options={options} folded={false} />
        </aside>
      ) : (
        <button
          onClick={() => setSidebar(true)}
          title="Show filters"
          aria-label="Show filters"
          className="hidden shrink-0 self-start -mr-3 rounded px-1.5 text-sm text-cream-dim/60 transition-colors hover:bg-muted/40 hover:text-cream lg:block"
        >
          »{activeCount > 0 && <span className="ml-1 text-xs text-accent-light">{activeCount}</span>}
        </button>
      )}

      <FilterDrawer open={drawerOpen} onClose={() => setDrawerOpen(false)} options={options} count={count} hasMore={hasMore} />

      <SidebarContext.Provider value={sidebarOpen}>
        <div className="min-w-0 flex-1">
          <Toolbar count={count} hasMore={hasMore} onOpenFilters={() => setDrawerOpen(true)} />
          <div className={`transition-opacity ${pending ? "opacity-50" : ""}`} aria-busy={pending}>
            {children}
          </div>
        </div>
      </SidebarContext.Provider>
    </div>
  );
}

/** Sealed catalogue browser: search + sort toolbar, collapsible filter sidebar on desktop and a drawer below lg. */
export function SealedBrowser({ state, options, count, hasMore, sidebarHidden = false, children }: {
  state: SealedState;
  options: SealedOptions;
  /** Products on this page (max 100); `hasMore` adds the "+". */
  count: number;
  hasMore: boolean;
  sidebarHidden?: boolean;
  children: ReactNode;
}) {
  return (
    <SealedNavProvider state={state}>
      <Browser options={options} count={count} hasMore={hasMore} sidebarHidden={sidebarHidden}>
        {children}
      </Browser>
    </SealedNavProvider>
  );
}

/** Result grid — server-rendered tiles inside, columns follow the desktop sidebar. */
export function SealedGrid({ children }: { children: ReactNode }) {
  const sidebarOpen = useContext(SidebarContext);
  return (
    <div className={`grid grid-cols-2 gap-3 sm:grid-cols-3 ${sidebarOpen ? "lg:grid-cols-4" : "lg:grid-cols-5"}`}>
      {children}
    </div>
  );
}

/** Prev/next as real links, built from the same URL state the browser uses. */
export function SealedPagination({ page, hasMore }: { page: number; hasMore: boolean }) {
  const { state } = useSealedNav();
  if (page <= 1 && !hasMore) return null;
  const linkClass = `${pillClass(false, "rounded-lg")} inline-flex min-h-11 items-center sm:min-h-0`;

  return (
    <nav className="mt-6 flex items-center justify-center gap-3" aria-label="Pagination">
      {page > 1 && <a className={linkClass} href={sealedHref({ ...state, page: page - 1 })}>← Prev</a>}
      <span className="text-sm text-cream-dim">Page {page}</span>
      {hasMore && <a className={linkClass} href={sealedHref({ ...state, page: page + 1 })}>Next →</a>}
    </nav>
  );
}
