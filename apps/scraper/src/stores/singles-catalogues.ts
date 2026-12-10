import * as cheerio from "cheerio";
import { extractTreatment, normaliseCondition, stripVariant, type ScrapedCard } from "@mtg-au/shared";
import { BaseScraper } from "./base-scraper.js";

export type Retailer = "magic_hothub" | "decked_out_gaming" | "warhold";
const starts = {
  magic_hothub: "https://www.magiccards.com.au/single-cards?title=&&field_cost_value=&field_type_value=&&field_condition_tid=All&commerce_price_amount[min]=&commerce_price_amount[max]=&commerce_stock_value[min]=&commerce_stock_value[max]=&field_foil_value=All&field_color_value=&order=commerce_stock&sort=desc",
  decked_out_gaming: "https://www.deckedoutgaming.com/magic-singles",
  warhold: "https://www.warhold.com.au/singles/mtg",
};
function local(value: string, base: string) {
  if (!value) throw new Error("Missing retailer URL");
  const url = new URL(value, base);
  if (url.origin !== new URL(base).origin) throw new Error("Unexpected retailer link");
  return url.href;
}
function row(name: string, setName: string | null, setCode: string | null, collectorNumber: string | null,
  finish: ScrapedCard["finish"], condition: string | null, amount: string, sourceUrl: string, inStock: boolean): ScrapedCard {
  if (!/^\d+(\.\d{1,2})?$/.test(amount) || Number(amount) <= 0 || !name) throw new Error("Invalid selling offer");
  return { rawName: name, setName, setCode, collectorNumber, finish, isFoil: finish !== "nonfoil", condition,
    price: Number(amount).toFixed(2), sourceUrl, inStock, priceType: "sell" };
}
const finishOf = (label: string) => /\bnon[ -]?foil\b/i.test(label) ? "nonfoil" : /etched/i.test(label) ? "etched" : /foil/i.test(label) ? "foil" : "nonfoil";

export function readCatalogue(id: Retailer, html: string, url: string) {
  const $ = cheerio.load(html);
  const offers: ScrapedCard[] = [], links: string[] = [];
  if (id === "magic_hothub") {
    const rows = $("tr").has(".views-field-commerce-price").filter((_, el) => $(el).children("td").length > 0);
    if (!rows.length) throw new Error("Missing Magic Hothub singles table");
    rows.each((_, el) => {
      const r = $(el), title = r.find(".views-field-title-1 a"), name = title.text().trim();
      const image = r.find("img").attr("src") ?? "";
      const printing = /\/([a-z0-9]+)-(\d+[a-z]?)-/i.exec(image);
      const stock = r.find(".views-field-commerce-stock").text().trim();
      if (!stock && r.find("form.out-of-stock").length) return;
      if (!/^\d+$/.test(stock)) throw new Error("Unknown Magic Hothub stock");
      const label = /^\s*\(([^)]+)\)/.exec(name)?.[1] ?? "";
      const card = row(name.replace(/^\s*\([^)]+\)\s*/, ""), r.find(".views-field-field-set").text().trim(),
        printing?.[1]?.toLowerCase() ?? null, printing?.[2] ?? null, finishOf(name), normaliseCondition(r.find(".views-field-field-condition").text().trim().replace(/^NM\/M$/, "NM")),
        r.find(".views-field-commerce-price").text().trim().replace(/^\$/, ""), local(title.attr("href") ?? "", url), Number(stock) > 0);
      card.inventoryQuantity = Number(stock);
      card.sourceTitle = name;
      card.treatment = extractTreatment(label);
      offers.push(card);
    });
    const next = $(".pager-next a").attr("href");
    if (next) links.push(local(next,url));
  } else if (id === "decked_out_gaming") {
    const categories = $(".sub_category_block .sub_cat_block").parent("a");
    categories.each((_, a) => { links.push(local($(a).attr("href") ?? "", url)); });
    const products = $("#search_cont .thumbnail");
    if (!categories.length && !products.length && !/no products (?:found|available)/i.test($("main,#main-content").text())) throw new Error("Missing Decked Out singles catalogue");
    products.each((_, el) => {
      const p = $(el), title = p.find('[itemprop="name"] a'), name = title.text().trim();
      const sku = p.find('input[name^="sku"]').attr("value") ?? "";
      const printing = /^MTG-([A-Z0-9]+)-(\d+[a-z]?)(?:-F)?$/i.exec(sku);
      const currency = p.find('[itemprop="priceCurrency"]').attr("content");
      if (currency !== "AUD") throw new Error("Unexpected Decked Out currency");
      const clean = name.replace(/\s+-\s+[A-Z0-9]{2,6}$/i,"").replace(/\s+FOIL$/i,"");
      const card = row(stripVariant(clean), null, printing?.[1].toLowerCase() ?? null, printing?.[2].replace(/^0+(?=\d)/,"") ?? null,
        finishOf(name+" "+(/-F$/i.test(sku)?"foil":"")), null, p.find('[itemprop="price"]').text().trim().replace(/^AUD\s*\$/,""),
        local(title.attr("href") ?? "",url), !!p.find("button.addtocart").length);
      card.sourceSku = sku || null;
      if (!printing) card.unmatchedReason = "Unverified Decked Out printing SKU";
      card.sourceTitle = name;
      card.treatment = extractTreatment(name);
      offers.push(card);
    });
    const next = $(".pagination a").has(".fa-chevron-right").attr("href");
    if (next) links.push(local(next,url));
  } else {
    const chunks: string[] = [];
    $("script").each((_,el) => {
      const m = /^self\.__next_f\.push\((\[1,[\s\S]*\])\)$/.exec($(el).text().trim());
      if (m) chunks.push(JSON.parse(m[1])[1]);
    });
    const line = chunks.join("").split("\n").find(l => l.includes('"scope":"game"') && l.includes('"cards":['));
    if (!line) throw new Error("Missing Warhold MTG inventory");
    const props = JSON.parse(line.slice(line.indexOf(":")+1))[3];
    if (props.title !== "Magic: The Gathering" || !props.cards?.length) throw new Error("Unexpected Warhold catalogue");
    for (const c of props.cards) for (const f of c.finishes) {
      if (f.availability === "unavailable" && !f.href) continue;
      if (!["available","unavailable"].includes(f.availability)) throw new Error("Unknown Warhold availability");
      if (f.graded || !f.href || !/^gid:\/\/shopify\/ProductVariant\/\d+$/.test(f.variantId)) continue;
      const card = row(stripVariant(c.name), c.setName, c.setCode?.toLowerCase() ?? null, c.number, finishOf(f.label),
        normaliseCondition(f.condition ?? ""), String(f.price), local(f.href,url), f.availability === "available");
      card.sourceVariantId = f.variantId;
      if (!/^(normal|nonfoil|foil|etched|etched foil)$/i.test(f.label)) card.unmatchedReason = "Unverified Warhold finish";
      card.sourceTitle = `${c.name} ${f.label}`;
      card.treatment = extractTreatment(c.name);
      offers.push(card);
    }
  }
  return { offers, links: [...new Set(links)] };
}

export class SinglesCatalogueScraper extends BaseScraper {
  constructor(readonly id: Retailer) { super(); }
  async *scrapeAll() {
    const queue = [starts[this.id]], seen = new Set<string>(), emitted = new Set<string>();
    for (const url of queue) {
      if (seen.has(url)) continue;
      seen.add(url);
      const page = readCatalogue(this.id, await this.fetchHtmlDirect(url, "ScryMarket/1.0 (Australian MTG singles)"), url);
      queue.push(...page.links);
      for (const offer of page.offers) {
        const key = JSON.stringify([offer.sourceUrl,offer.finish,offer.condition]);
        if (!emitted.has(key)) { emitted.add(key); yield offer; }
      }
    }
  }
}
