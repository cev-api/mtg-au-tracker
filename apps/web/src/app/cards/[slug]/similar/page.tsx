import { notFound } from "next/navigation";
import { findSimilar, type SimilarFilters } from "@/lib/db/similar";
import { ListingTile, UnlistedTile } from "@/app/search-v2/ListingTile";
import { ManaText } from "@/app/ManaText";
import type { SimilarityMode } from "@mtg-au/shared";

export const metadata = { title: "Find Similar | Scrymarket" };
const modes: [SimilarityMode, string][] = [
  ["all", "All similar cards"],
  ["closest", "Closest mechanical matches"],
  ["triggers", "Similar triggers"],
  ["effects", "Similar effects"],
  ["tokens", "Token generation"],
  ["recurring", "Recurring abilities"],
];

function MatchedRules({ text, match }: { text: string | null; match: string }) {
  if (!text) return null;
  const index = match ? text.indexOf(match) : -1;
  return (
    <p className="whitespace-pre-line text-xs leading-relaxed text-cream-dim">
      {index < 0 ? <ManaText text={text} /> : <><ManaText text={text.slice(0, index)} /><mark className="rounded-sm bg-amber-200/10 text-cream"><ManaText text={match} /></mark><ManaText text={text.slice(index + match.length)} /></>}
    </p>
  );
}
export default async function SimilarPage({
  params,
  searchParams,
}: {
  params: Promise<{ slug: string }>;
  searchParams: Promise<Record<string, string | string[] | undefined>>;
}) {
  const { slug } = await params,
    query = await searchParams;
  const get = (key: string) =>
    typeof query[key] === "string" ? (query[key] as string) : "";
  const number = (key: string) =>
    get(key) !== "" &&
    Number.isFinite(Number(get(key))) &&
    Number(get(key)) >= 0
      ? Number(get(key))
      : null;
  const filters: SimilarFilters = {
    mode: modes.find(([key]) => key === get("mode"))?.[0] ?? "all",
    ability: number("ability"),
    mechanic: get("mechanic"),
    identity:
      !get("identity") || /^(any|\*)$/i.test(get("identity"))
        ? ["*"]
        : get("identity").toLowerCase() === "colorless"
          ? []
          : [
              ...new Set(
                [...get("identity").toUpperCase()].filter((c) =>
                  "WUBRG".includes(c),
                ),
              ),
            ],
    format: get("format"),
    type: get("type").slice(0, 80),
    rarity: get("rarity"),
    maxPrice: number("price"),
    maxMana: number("mana"),
    stock: get("stock") === "1",
    sort: get("sort"),
  };
  const data = await findSimilar(slug, filters);
  if (!data) notFound();
  const input = "rounded border border-subtle bg-surface p-2 text-sm w-full";
  return (
    <div className="space-y-6">
      <a
        className="text-accent-light"
        href={`/cards/${data.source.slug ?? data.source.id}`}
      >
        ← {data.source.name}
      </a>
      <h1 className="text-2xl font-bold">Find Similar</h1>
      <p className="text-cream-dim">
        Explore cards that share rules and gameplay effects with{" "}
        {data.source.name}. Matches describe mechanics; they do not guarantee
        interchangeable cards.
      </p>
      <form className="rounded-lg border border-subtle bg-muted p-4 grid gap-3 sm:grid-cols-3 lg:grid-cols-4">
        <label>
          Match mode
          <select className={input} name="mode" defaultValue={filters.mode}>
            {modes.map(([key, label]) => (
              <option key={key} value={key}>
                {label}
              </option>
            ))}
          </select>
        </label>
        <label>
          Ability
          <select
            className={input}
            name="ability"
            defaultValue={filters.ability ?? ""}
          >
            <option value="">Whole card</option>
            {data.mechanics.abilities.map((a, i) => (
              <option key={i} value={i}>
                {i + 1}. {a.text.slice(0, 80)}
              </option>
            ))}
          </select>
        </label>
        <label>
          Mechanic
          <select
            className={input}
            name="mechanic"
            defaultValue={filters.mechanic}
          >
            <option value="">All mechanics</option>
            {data.mechanics.tags.map((t) => (
              <option key={t} value={t}>
                {t.replace(/^[^:]+:/, "")}
              </option>
            ))}
          </select>
        </label>
        <label>
          Commander colours
          <input
            className={input}
            name="identity"
            defaultValue={get("identity")}
            placeholder="Any, WUBRG, or colorless"
          />
        </label>
        <label>
          Format
          <select className={input} name="format" defaultValue={filters.format}>
            <option value="">Any format</option>
            {[
              "commander",
              "standard",
              "modern",
              "pioneer",
              "pauper",
              "legacy",
              "vintage",
            ].map((f) => (
              <option key={f}>{f}</option>
            ))}
          </select>
        </label>
        <label>
          Card or creature type
          <input
            className={input}
            name="type"
            defaultValue={filters.type}
            placeholder="e.g. Enchantment"
          />
        </label>
        <label>
          Rarity
          <select className={input} name="rarity" defaultValue={filters.rarity}>
            <option value="">Any rarity</option>
            {["common", "uncommon", "rare", "mythic"].map((r) => (
              <option key={r}>{r}</option>
            ))}
          </select>
        </label>
        <label>
          Maximum price (AUD)
          <input
            className={input}
            type="number"
            min="0"
            step="0.01"
            name="price"
            defaultValue={filters.maxPrice ?? ""}
          />
        </label>
        <label>
          Maximum mana value
          <input
            className={input}
            type="number"
            min="0"
            name="mana"
            defaultValue={filters.maxMana ?? ""}
          />
        </label>
        <label>
          Sort
          <select className={input} name="sort" defaultValue={filters.sort}>
            <option value="">Mechanical relevance</option>
            <option value="price">Lowest price</option>
            <option value="mana">Mana value</option>
            <option value="retailers">Retailer availability</option>
          </select>
        </label>
        <label className="self-center">
          <input
            type="checkbox"
            name="stock"
            value="1"
            defaultChecked={filters.stock}
          />{" "}
          In stock only
        </label>
        <button className="rounded bg-accent p-2 text-white self-end">
          Find matches
        </button>
      </form>
      {!data.results.length && (
        <p className="rounded-lg border border-subtle p-6">
          {data.ready
            ? "No matches for these filters."
            : "The local rules index is being initialized from existing Oracle text. No retailer scrape is required."}{" "}
          Try a broader ability or fewer filters. Newly imported mechanics
          become searchable after the next feature refresh.
        </p>
      )}
      <div className="grid grid-cols-2 sm:grid-cols-3 lg:grid-cols-4 gap-4">
        {data.results.map((c) => (
          <article key={c.id} className="space-y-2">
            {c.tile ? (
              <ListingTile
                tile={{ ...c.tile, key: c.id, price: Number(c.tile.price), mana_cost: c.mana_cost, colors: c.colors }}
                view="card"
                query=""
              ><MatchedRules text={c.oracle_text} match={c.text} /></ListingTile>
            ) : (
              <UnlistedTile
                card={{
                  card_id: c.id,
                  slug: c.slug,
                  name: c.name,
                  mana_cost: c.mana_cost,
                  colors: c.colors,
                  flavor_name: null,
                  image_uri: c.image_uri,
                  set_code: null,
                  set_name: null,
                  rarity: null,
                  released_at: null,
                  upcoming: false,
                }}
                query=""
              ><MatchedRules text={c.oracle_text} match={c.text} /></UnlistedTile>
            )}
          </article>
        ))}
      </div>
      <p className="text-xs text-cream-dim">
        Structured effects rank first, then triggers, token characteristics and
        limited wording similarity. Up to 600 indexed candidates are scored; 48
        results shown.{" "}
        {data.capped &&
          "The candidate limit was reached; refine the mechanic filter."}{" "}
        Prices are fresh near-mint asking prices; postage is separate. Rules
        templates are approximate; review the Oracle text.
      </p>
    </div>
  );
}
