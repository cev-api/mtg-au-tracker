# Traditional and Surge Foil identity

Surge Foil is Scryfall `promo_types: ["surgefoil"]`, independently of the `foil` finish and artwork treatment. The existing printing catalogue already stores this metadata; no schema change or Scryfall reimport is required.

The shared matcher enforces this distinction for every store and eBay, across exact identifiers, legacy matching, fuzzy matching, language relaxation, catalogue cleanup and alternate-name retries. Adapters retain original product/variant text before stripping suffixes from card names. Surge Foil, Surgefoil and Surge-Foil labels are recognized. A source declaring only ordinary foil is never silently assigned to a Surge printing. Unlabelled special foils and contradictory identifiers are withheld for review rather than guessed. Location-variant grouping also keeps the two foil claims separate.

The reported Gleaming Splendor example links to Surge printing HOB #275. The retailer's $180 product is titled `Gleaming Splendor (Borderless) [The Hobbit]`, with variant `Near Mint Foil`, but its SKU is `HOB-275-EN-FO-1`. That contradicts its ordinary-foil description. The fix rejects that offer instead of guessing that the intended number was #239. Correctly labelled Surge offers remain on #275.

Card detail labels, price-table filters, search badges, set offers and newly added want-list items carry the existing `promo_types` metadata. Traditional Borderless Foil and Borderless Surge Foil have distinct labels. Source text is retained in new offer metadata and unmatched review rows.

After deployment, labels update from the existing database. Previously matched retailer offers are revalidated when their stores next refresh; they are not rewritten merely by deploying code. The example needs only the affected retailer refresh, not a whole catalogue scrape:

```sh
pnpm --filter @mtg-au/scraper scrape:mtg_singles_aus
```

That command republishes the retailer, rebuilds current listings and refreshes market statistics. Newly rejected URLs are excluded from old-listing retention. Other stores pick up the shared rule on their next normal refresh. Existing historical prices/events are not retrospectively reassigned to another printing.


## Nonfoil / foil source audit

The Tabernacle Rith example exposed product-wide tags describing multiple variants: both `Foil` and `NonFoil` were attached to a product whose $3.50 `Near Mint` variant was nonfoil. Tags are now order-independent; conflicting tags provide no finish. Each variant uses its own SKU/finish option, and unlabelled condition variants are nonfoil when paired with explicit foil siblings. Recognized contradictory SKU/variant evidence is retained as unmatched. Tabernacle inventory-only SKUs supply finish without inventing set or collector numbers. Negative finish labels are checked before foil substrings across the applicable adapters. The shared matcher now requires the declared finish across legacy, fuzzy, exact and fallback paths.

The live audit has two complementary coverage measures, rather than treating absent legacy metadata as verified:

- `check:shopify --all` samples up to twelve products per configured scope at every enabled Shopify retailer and compares unchanged, unambiguous quotes with their published finishes. Unreachable sources and ambiguous equal-price finish variants are reported without guessing.
- `audit:finishes` scans stored inventory across all sources. It checks explicit, recognized retained SKUs against matched finishes; legacy rows without source metadata cannot be verified this way. `--apply --backup=/absolute/path.json` backs up all affected rows and observations before repairing exact same-printing finish counterparts. Conflicting titles or unavailable counterparts are quarantined. Correct target collisions retain the cheapest in-stock quote. Old invalid observations are retired without manufacturing sale/stock-loss events; historical events/prices are left intact.

`revalidate:finishes <store-id> ...` refreshes explicitly selected retailers using normal transactional publication and rebuilds derived listings once after the batch. A failed source retains its previous inventory and is reported as failed. It is suitable for the affected sources identified by a bounded audit; it does not claim that every legacy quote has been independently checked.


### Production validation — 2026-12-09

- 990 local tests passed, including PostgreSQL-engine repair tests; 20 optional tests skipped. Scraper/web typechecks and the native production build passed. Deployed runtime source hashes were checked against the working tree.
- The stored-data audit covered 1,890,415 offers from 91 sources; eight sources retained SKU evidence. Unverifiable legacy metadata is not counted as verified.
- Live samples covered all 84 remaining enabled Shopify sources: 83 responded and had no remaining observed finish conflicts after revalidation. Heretics Haven returned HTTP 429. Decked Out also blocked the separate full-refresh attempt; it had no published offers. Chromatic's former Shopify origin now redirects to its [Square storefront](https://www.chromaticgames.com.au/); the incompatible adapter was paused, with no published offers removed.
- Eight full source refreshes completed: Cardhouse, Crit Hit, Irresistible Force, TCG Singles, Kastle, Tabernacle, That Game Store and Warhold.
- The live Rith response assigns Tabernacle's in-stock $3.50 quote to nonfoil Invasion #267 and its unavailable $206 quote to the foil counterpart. Gleaming Splendor's Surge #275 remains separated from regular foil #239, with the incorrectly matched $180 quote absent.
- Live verification used returned page data and database queries. The browser automation host was unavailable. These checks are bounded samples and source-metadata audits, not independent verification of every legacy quote.


### Play Mantis wrong-set match — 2026-12-10

Play Mantis prints the printing in its SKU: the Dominaria Remastered #122 nonfoil is `DMR-122` and the foil is `FDMR-122`. That finish-prefixed `SET-NUMBER` convention is not universal — `FIN` is a real set code, so a leading `F` means foil only where the store opts in. Play Mantis sets `skuFormat: "finish-prefixed-set-collector"`; a SKU outside that shape (including its `SFTMC-0076` / `TFRA-0005` special treatments) is withheld as unmatched rather than falling back to a name match.

The reported Gempalm Incinerator offer came from the legacy name-and-finish fallback: the store named no set, so Legions #94 won as the first foil candidate. The store now requires set + collector + finish from its own SKU, and its listings are accepted only as unambiguous exact printings.

Play Mantis's singles collection has also passed Shopify's 25,000-product pagination limit, which made the first revalidation abort before it could publish. Its product type is `Single Card` — verified across all 25,000 collection products; sealed product is `Sealed Product`, and the store's other TCGs (Cyberpunk, Hellbreak) are sealed only.

Corrected placements are superseded rather than retained. When a product is re-observed and its offer now resolves to a different printing, the old row is removed instead of being carried forward as an out-of-stock offer for `DELISTED_LISTING_RETENTION_DAYS`. Without that rule the reported Legions page would keep showing the Play Mantis offer as unavailable for a month, which looks like the original bug. Genuinely disappeared offers (different product path, or no fresh observation) are still retained as before.

The full revalidation (2026-12-10) published 63,795 offers with 57,469 matched, every match by set + collector. Play Mantis's $2 DMR #122 foil is now on DMR #122; the Legions #94 printing keeps only the other retailers' offers.

### Deals audit — 2026-12-10

Every row on `/stats?tab=deals` was checked against the evidence behind its cheapest offer. The rows were not one bug: four independent matching failures each produced a "same printing, one store far cheaper" result.

**A store category's packaging qualifier is not part of the set name.** The Games Cube files The Hobbit's extended-art printings under "The Hobbit Variants" and its surge foils under "Marvel Commander Surge Foils". Neither matched a Scryfall set, so the name alone chose a candidate — putting the Hobbit extended-art offer on the *Spotlight Series* promo and the Star Trek surge foil on the Apocalypse foil. Category labels now resolve through trailing qualifiers (`variants`, `surge foils`, `foils`, `singles`), apostrophe-free matching ("Dragons Maze" = "Dragon's Maze"), the `Commander: X` → `X Commander` convention, `FTV X` → `From the Vault: X`, and a curated table for the abbreviations that remain.

**A named set we cannot resolve is not permission to guess.** The legacy path used to keep the first candidate whenever name and finish matched. When the store named a set we could not resolve and the name existed in more than one set, the pool is now refused instead of guessed. That is what removes the remaining "cheap offer on a different set's printing" rows, at the cost of leaving them unmatched — an unpriced offer is recoverable, a wrong price is not.

**A collector number that points at another card is contradictory, not corrective.** The old fallback returned the collector hit at 0.9 whenever the name matched nothing in the index. Token products carry numbers that collide with real cards — "Beast Token // Thopter Token (008)" in Double Masters is Avacyn, Angel of Hope 2XM #8, and "Fish Token (005)" in Masters 25 is Armageddon A25 #5. The number is now only accepted when the name agrees with the printing, including its printed `flavor_name` for reskins; strict stores require exact agreement with the name, front face, flavor name, or the "flavor name + oracle name" form.

**A SKU that names the printing must be read.** Promo Pack listings (`PELD-239-PROMO-PACK-EN-NF-1`) are Scryfall collector `239p`, not the prerelease-stamped `239s` the same store sells separately; a marker word between the number and the language (`PSSH-5-GUAY-EN-FO-1`) is neither; and a ScryPOS SKU that puts the card name where the number goes (`MTG-EN-TRC-VINDICATE-001-NO-1`) still supplies the exact set. The Card Hub's `Name (136) (Commander: Marvel Super Heroes)` and `Name (112) (Secrets of Strixhaven)(Commander)` shapes are now parsed too — the trailing `(Commander)` belongs to the set label, and the two parentheticals may run together. Shuffled's `Exalted Angel (30A-P-010) - 30th Anniversary Play Promos Foil` is read from the set it names, because its `30A` code is equally the Anniversary Edition and its Play Promos.

Verified against the live catalogue with the matcher built from the production database, before and after the store refresh:

| Source listing | Resolved printing |
|---|---|
| The Games Cube "Riddles in the Dark - Extended Art" | The Hobbit #292 extended art (was Spotlight Series #12) |
| The Games Cube "Battlefield Forge - Surge Foil" | Star Trek Commander #514 surge foil (was Apocalypse #139 foil) |
| The Games Cube "Prairie Stream - Surge Foil" | Marvel Super Heroes Commander #257 surge foil (was Zendikar Expeditions #1 foil) |
| The Games Cube "Beast Token // Thopter Token (008) - Foil" | unmatched |
| The Card Hub "Morbid Opportunist (188)(Commander: Tarkir: Dragonstorm)" | Tarkir: Dragonstorm Commander #188 (was Special Guests #32) |
| The Card Hub "Yavimaya Coast (413)(Commander: Tarkir: Dragonstorm)" | Tarkir: Dragonstorm Commander #413 (was Apocalypse #143) |
| Shuffled "Exalted Angel (30A-P-010) - 30th Anniversary Play Promos Foil" | 30th Anniversary Play Promos #10 (was Judge Gift Cards 2006 #1) |
| Fabled Games "Aether Spellbomb [Mirrodin]" — unavailable foil variant | foil #141 at $53.30 out of stock; nonfoil #141 at $1.00 in stock (the foil row had carried the nonfoil's price and stock) |
| Ronin "Velomachus Lorehold (Promo Pack) [Strixhaven Promos]" | Promo Pack #245p (was prerelease-stamped #245s foil) |
| Kastle "Vindicate [Commander: Star Trek]" | Star Trek Commander #334 (was Apocalypse #126) |

A full store refresh republishes every source against the corrected rules; the deals list is only as good as the last complete scrape of each store, which is why stale rows from before the finish fixes appeared beside these.

### Catalogue set labels and the decorative slug — 2026-12-10

The Games Cube's product pages carry **two** categories, and a product can sit in the
wrong one for its title. The reported case: the Alpha printing of Northern Paladin
(moderate play, $1,267.18) was listed on the *Seventh Edition* printing, giving that
printing a $1,267 outlier beside $1.50.

Three facts, each verified live rather than assumed:

- **The slug is not the category.** `/catalog/magic_singles-legacy_core_sets-beta/…`
  serves a page titled `Alpha`. CrystalCommerce routes on the numeric id and the slug
  is decorative nav text, so `setNameFromSlug()` was deriving a set the page was not
  about. The `data-category` attribute is the authoritative label, and it matched the
  page's `<h1>` on **436 of 436** categories in a full sweep.
- **Catalogue labels are not Scryfall set names.** `Alpha`, `Beta`, `Unlimited`,
  `Revised`, `Revised/3rd Edition`, `Ftv 20`, `Portal 1`, `Star Trek: Stardates`,
  `Edge of Eternity: Stella Sights`, `Spider-Man Eternal` and the Middle-earth /
  Warhammer Commander spellings all failed to resolve. An unresolved label used to
  fall through to a name-only match, which is how the Alpha card became Seventh
  Edition.
- **Unresolved labels are now withheld, not guessed.** `resolveSetLabel()` peels
  packaging qualifiers, expands the `Commander:`/`FTV` shorthand and maps the
  remaining abbreviations; where a label still does not resolve and the card name
  exists in more than one set, the offer is left unmatched.

`resolveSetLabel()` is public so the read-only diagnostics can report which of a
store's own labels do not resolve, instead of finding out one wrong price at a time.

**Coverage cost, measured.** The Games Cube re-crawled 406 categories: 95,958
listings, 84,040 matched (87.6%, down from 90.1%), 11,918 unmatched. The increase is
not new breakage — it is offers that previously received a *wrong* price:

| Bucket | Unmatched | Why |
|---|---|---|
| Non-English variants (Japanese, Italian) | 1,619 | Scryfall's `default_cards` index holds English printings only, so these can never match |
| Aggregate / bundle labels (`Magic Promos`, `Promo Packs`, `Mystery Booster Playtest`, block labels) | ~2,000 | No single Scryfall set; withheld by design |
| `- Retro Frame` titles | ~1,500 | The suffix is not stripped from the card name, so the name lookup misses |
| Everything else | remainder | Categories whose product is filed under a set the card is not in |

The retro-frame naming is the obvious next improvement; it was left out of this change
because stripping the suffix alone makes the printing ambiguous within one set (retro
and normal frames share it), and guessing there would repeat the same class of bug.

### One default seller view per printing

Card URLs no longer select a stock filter. Legacy `stock=all`, `stock=out` and `stock=in` parameters redirect to the same printing URL with that parameter removed. Search context and the exact printing ID are preserved. Stock filtering remains an on-page control. The page itself ignores legacy URL stock state, and search/printing tiles no longer generate stock overrides. Redirects use the public request host and forwarded protocol, including when Next's internal URL is localhost behind the reverse proxy.


Printing links use a dedicated cached path so the initial server-rendered table is already scoped. The path takes precedence over a contradictory printing query; unknown or foreign printing IDs return 404. Clearing the printing navigates back to the card route. Exact printing views include unavailable offers after available ones, with the stock count shown.

Shopify purchase URLs select the exact variant for every adapter configuration, including the chosen location variant. Existing stored product-only URLs gain that selection on the next source refresh; deployment alone does not rewrite them. Explicit etched variant/SKU evidence refines a generic foil title, and contradictory location SKU/title finish claims are withheld.
