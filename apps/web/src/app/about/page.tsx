import { RetailerName } from "@/app/RetailerName";
import type { Metadata } from "next";
import { getStores, getAvailableInventory } from "@/lib/db";
import { applyAffiliateParams, getAffiliateConfig } from "@/lib/affiliate";
import { retailerLabel } from "@/lib/retailer-location";

export const metadata: Metadata = {
  title: "About — MTGMarket",
  description: "What MTGMarket is, how it works, and who built it.",
};

export const dynamic = "force-dynamic";

export default async function AboutPage() {
  const [stores, inventory] = await Promise.all([getStores(), getAvailableInventory()]);
  const retailCount = stores.filter((s) => s.id !== "ebay_au").length;
  const affiliate = getAffiliateConfig();

  return (
    <div className="max-w-2xl mx-auto py-8 space-y-10">
      <header className="space-y-4">
        <h1 className="text-3xl font-bold text-cream">About MTGMarket</h1>
        <p className="text-cream-dim leading-relaxed">
          MTGMarket is developed as a fork of <a href="https://github.com/luperr/mtg-au-tracker" className="text-accent hover:underline">Scrymarket</a>,
          with improvements, new features and more stores for Australian players.
        </p>
        <p className="text-cream-dim leading-relaxed">
          My love of Star Trek brought me to Magic: The Gathering. Once Star Trek arrived in
          Magic, I was hooked and bought as many boosters and boxes as I could. I later found
          Scrymarket and decided to improve it because it&apos;s something I enjoy doing.
        </p>
        <p className="text-cream-dim leading-relaxed">
          We have {retailCount} enabled retailer sources{stores.some((s) => s.id === "ebay_au") ? " plus eBay AU" : ""}.
          Currently, {inventory.retailerCount} distinct retailers have fresh, in-stock singles listings shown on the site.
          The counts differ because some enabled sources have no qualifying listings at the moment, and marketplace sellers may be counted separately.
          In the future, the site may cover other trading card games such as Pokémon too.
        </p>
      </header>

      <section className="space-y-4">
        <h2 className="text-xl font-semibold text-cream">Stores we cover</h2>
        <div className="grid grid-cols-4 sm:grid-cols-6 gap-3">
          {stores.map((store) => {
            const domain = new URL(store.base_url).hostname;
            const logoSrc = store.logo_url
              ?? `https://www.google.com/s2/favicons?domain=${domain}&sz=64`;
            return (
              <a
                key={store.id}
                href={applyAffiliateParams(store.base_url, store.id, {
                  campaignId: affiliate.campaignId,
                  rotationId: affiliate.rotationId,
                  customId: "about-stores",
                })}
                target="_blank"
                rel="noopener noreferrer"
                title={store.name}
                className="flex flex-col items-center gap-1.5 p-2.5 rounded-lg border border-accent-border hover:border-accent transition-colors text-center group"
              >
                {/* eslint-disable-next-line @next/next/no-img-element */}
                <img
                  src={logoSrc}
                  alt={store.name}
                  width={40}
                  height={40}
                  className="rounded object-contain w-10 h-10"
                />
                <span className="text-xs text-cream-dim group-hover:text-cream transition-colors leading-tight">
                  {<RetailerName label={retailerLabel(store.name, store.id)} />}
                </span>
              </a>
            );
          })}
        </div>
        <p className="text-base text-cream text-center pt-2">
          If your local game store is on this list — buy from them first. Keep your LGS alive.
        </p>
      </section>
    </div>
  );
}
