import { beforeEach, describe, expect, it, vi } from "vitest";
const state = vi.hoisted(() => ({ load: vi.fn(), register: vi.fn(), select: vi.fn() }));
vi.mock("../lib/page-state.js", () => ({ loadTrackedPages: state.load, registerDiscoveredPages: state.register, selectDuePages: state.select }));
import { BzaarIncrementalScraper, parseBzaarListing, type BzaarCard, type BzaarListing } from "./bzaar.js";

const card: BzaarCard = { bzaar_id: "5c208fd5-ee2e-4257-96f6-faa71171d229", scryfall_id: "06be8262-4636-4a2c-a0c8-de741cf45aed",
  name: "Sol Ring", set_name: "Doctor Who", set_code: "who", collector_number: "836", finish: "surge_foil" };
const listing: BzaarListing = { listing_id: "f2a1ab2e-155d-424c-a16d-138f323451ea", seller_id: "a839f8a0-0d75-4447-a7b5-293f15fd13ed",
  seller_name: "bootydoo", seller_state: "NSW", condition: "NM", finish: "surge_foil", language: "en", quantity: 1, price_cents: 2239, shipping_cents: 700 };
const url = parseBzaarListing(card, listing)!.sourceUrl;
class Replay extends BzaarIncrementalScraper {
  constructor(private readonly invalid = false) { super("bzaar", 1); }
  protected override async postJson<T>(): Promise<T> {
    return { results: [card], counts: [{ bzaar_id: card.bzaar_id, listing_count: 1 }], hasMore: false, nextOffset: 1 } as T;
  }
  protected override async fetchJson<T>(): Promise<T> {
    return { listings: [this.invalid ? { ...listing, seller_state: "" } : listing] } as T;
  }
}
describe("Bzaar incremental pages", () => {
  beforeEach(() => {
    state.load.mockReset().mockResolvedValue(new Map()); state.register.mockReset().mockResolvedValue(undefined);
    state.select.mockReset().mockResolvedValue({ pages: [{ pageKey: url, pageUrl: url }], due: 1 });
  });
  it("uses the full query as the page identity and records only after yielding", async () => {
    const scraper = new Replay(); const iter = scraper.scrapeAll();
    const first = await iter.next(); expect(first.value).toMatchObject({ sourcePageKey: url, sourceUrl: url });
    expect(scraper.takePageObservations()).toEqual([]);
    expect((await iter.next()).done).toBe(true);
    expect(scraper.takePageObservations()).toMatchObject([{ pageKey: url, pageUrl: url, verified: true, offers: 1 }]);
    expect(state.register).toHaveBeenCalledWith("bzaar", [{ pageKey: url, pageUrl: url }]);
    await scraper.close();
  });
  it("does not verify an ambiguous or missing seller location", async () => {
    const scraper = new Replay(true);
    for await (const _ of scraper.scrapeAll()) { /* consume */ }
    expect(scraper.takePageObservations()).toMatchObject([{ pageKey: url, verified: false, offers: 0 }]);
    await scraper.close();
  });
  it("records unsupported foil treatments without aborting other printings", async () => {
    class UnknownFinish extends Replay {
      protected override async postJson<T>(): Promise<T> {
        const other = { ...card, bzaar_id: "b311b2be-6c36-4742-8214-5ec4e2be5407", finish: "unrecognised_foil" };
        return { results: [other, card], counts: [{ bzaar_id: other.bzaar_id, listing_count: 1 },
          { bzaar_id: card.bzaar_id, listing_count: 1 }], hasMore: false, nextOffset: 2 } as T;
      }
    }
    const scraper = new UnknownFinish();
    const offers = []; for await (const offer of scraper.scrapeAll()) offers.push(offer);
    expect(offers).toHaveLength(1); expect(scraper.unsupportedFinishes).toBe(1);
    await scraper.close();
  });
});
