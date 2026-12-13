import { extractTreatment, stripVariant } from "@mtg-au/shared";
import { normaliseLanguage } from "../../lib/language.js";
import { parseSkuData } from "../sku-parser.js";
import type { DialectTitleResult, ShopifyProduct, ShopifyVariant } from "../shopify-types.js";
import type { ShopifyStoreConfig } from "../stores.config.js";

export function parseCatalogueTitle(product: ShopifyProduct, format: ShopifyStoreConfig["titleFormat"], multipleTreatments = false): DialectTitleResult | null {
  const title = product.title.trim();
  if (format === "crystal-collectables") {
    // The site's stock condition and language are product tags, not variant
    // options. Only the documented English/NM single-variant shape is safe.
    if (!product.tags.includes("English") || !product.tags.includes("Near Mint") ||
        product.tags.some((tag) => /^(?:Lightly Played|Moderately Played|Heavily Played|Damaged|Japanese)$/i.test(tag)) ||
        product.variants.length !== 1 || product.variants[0].title !== "Default Title") return null;
    const match = /^(.+?)\s+\[([a-z0-9]{2,6})\/(\d+[a-z]?)\](?:\s+\d{4})?\s+Magic: The Gathering$/i.exec(title);
    if (!match) return null;
    // Some foil-only printings omit a finish entirely, so absence of "foil" is not
    // evidence of a nonfoil copy. When the title states no finish, the exact
    // printing's supported finishes decide: one finish resolves, more stay unmatched.
    if (!/\b(?:non[ -]?)?foil\b/i.test(match[1])) {
      return { cardName: stripVariant(match[1].replace(/\s*\(\d+\)/g, "")), setCode: match[2].toLowerCase(), setName: null,
        collectorNumber: match[3].replace(/^0+(?=\d)/, ""), titleFoil: null, titleFinish: null,
        treatment: extractTreatment(title) ?? null, finishFromExactPrinting: true };
    }
    const finish = /\bnon[ -]?foil\b/i.test(match[1]) ? "nonfoil" : /\betched\s+foil\b/i.test(match[1]) ? "etched" : "foil";
    return { cardName: stripVariant(match[1].replace(/\s*\(\d+\)/g, "")), setCode: match[2].toLowerCase(), setName: null,
      collectorNumber: match[3].replace(/^0+(?=\d)/, ""), titleFoil: finish !== "nonfoil", titleFinish: finish,
      treatment: extractTreatment(title) ?? null };
  }
  if (format === "sku-printing") {
    // Stores like Hololuck carry set and collector only in the SKU
    // (MTG-SIN-TLA-77) while the title wraps the name in emoji and set prose.
    const sku = parseSkuData(product.variants[0]?.sku);
    if (!sku.setCode || !sku.collectorNumber) return null;
    const name = title
      .replace(/[\u{1F000}-\u{1FAFF}\u{2600}-\u{27BF}\u{2728}\u{FE0F}\u{200D}]/gu, " ")
      .replace(/\s+/g, " ")
      .trim()
      .split(/\s+-\s+/)[0]
      .replace(/\s+(?:BORDERLESS|SHOWCASE|EXTENDED ART|FULL ART|SURGE FOIL|ETCHED FOIL|FOIL)\b/gi, "")
      .trim();
    if (!name) return null;
    const foil = /\b(?:SURGE\s+|ETCHED\s+)?FOIL\b/i.test(title);
    return { cardName: name, setCode: sku.setCode, setName: null, collectorNumber: sku.collectorNumber,
      titleFoil: foil, titleFinish: foil ? "foil" : "nonfoil",
      treatment: extractTreatment(title) ?? null };
  }
  if (format === "out-of-action") {
    // Observed CS-* SKUs are inventory IDs, not printing identifiers. Require the
    // complete single-card title, collector number, known set and NM condition.
    const match = /^MTG\s+(.+?)\s+(\d+[a-z]?)\s+(The Hobbit(?:: Eternal Legal)?)(?:\s+(Foil|Nonfoil))?\s+NM$/i.exec(title);
    if (!match || !product.variants.every((variant) => /^CS-[A-Z0-9]+$/i.test(variant.sku ?? ""))) return null;
    const finish = match[4]?.toLowerCase() === "foil" ? "foil" : "nonfoil";
    return { cardName: stripVariant(match[1]), collectorNumber: match[2].replace(/^0+(?=\d)/, ""),
      setCode: /Eternal Legal/i.test(match[3]) ? "hoc" : "hob", setName: null,
      titleFoil: finish === "foil", titleFinish: finish, treatment: extractTreatment(title) ?? null };
  }
  if (format === "description-printing") {
    // The title carries the name, collector and rarity; the product description
    // repeats them and adds the set name and stated condition. Non-English stock
    // is explicitly labelled as such and is never resolved as an English printing.
    if (!product.description || /\bnon[-\s]?english\b|\b(?:japanese|korean|german|french|italian|spanish|portuguese|russian|chinese)\b/i.test(`${title} ${product.description}`)) return null;
    const clean = title.replace(/\s+magic:\s*the\s+gathering\b/gi, " ").replace(/\s+/g, " ").trim();
    // The finish is a structured field at the end of the title (after the rarity) and
    // immediately before the rarity in the description. It is never inferred from a
    // name: "Foil" is a Mercadian Masques rare, and the word appears in ordinary prose.
    const finishToken = (value: string | undefined): "nonfoil" | "foil" | "etched" | null => {
      if (!value) return null;
      if (/non[\s-]?foil/i.test(value)) return "nonfoil";
      if (/etched\s+foil/i.test(value)) return "etched";
      return /\bfoil\b/i.test(value) ? "foil" : null;
    };
    const FINISH = String.raw`(?:Non[\s-]?Foil|Etched\s+Foil|Surge\s+Foil|Foil)`;
    const match = new RegExp(String.raw`^(.+?)\s+(\d{1,4}[a-z]?)\s+(?:Mythic|Rare|Uncommon|Common|Land|Special|Promo)(?:\s+(${FINISH}))?$`, "i").exec(clean);
    if (!match) return null;
    const name = stripVariant(match[1].replace(/\s*\(\d+\)$/, "").trim());
    const collectorNumber = match[2].replace(/^0+(?=\d)/, "").toLowerCase();
    const body = product.description.replace(/<br\s*\/?>/gi, " ").replace(/<[^>]*>/g, " ")
      .replace(/&amp;/g, "&").replace(/&#0?39;|&apos;/g, "'").replace(/&quot;/g, '"')
      .replace(/&nbsp;/g, " ").replace(/&lt;/g, "<").replace(/&gt;/g, ">");
    // Reading the description as text; it is never rendered.
    const text = body.replace(/\s+/g, " ").split(/Please view images/i)[0]!.trim();
    const escape = (value: string) => value.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
    const printed = new RegExp(
      `^(${escape(name)})(?:\\s*\\([^()]*\\))*\\s+${escape(match[2])}\\s+(.+?)\\s+(${FINISH}\\s+)?(?:Mythic|Rare|Uncommon|Common|Land|Special|Promo)\\b(?:\\s+(NM|LP|MP|HP|DMG))`,
      "i",
    ).exec(text);
    const finish = finishToken(match[3]) ?? finishToken(printed?.[3]?.trim()) ?? "nonfoil";
    if (!printed || !printed[4]) return null;
    return { cardName: stripVariant(printed[1].trim()), setCode: null, setName: printed[2].trim(), collectorNumber,
      condition: printed[4].toUpperCase(), titleFoil: finish !== "nonfoil", titleFinish: finish, treatment: extractTreatment(title) ?? null };
  }
  if (format === "retailer-catalogue") {
    if (/\b(?:LP|MP|HP|Damaged)\b/i.test(title)) return null;
    let name: string | undefined, code: string | undefined, number: string | undefined, set: string | undefined;
    const heroes = /^(.+?)\s+[MRUC]\s+(.+?)\s+(\d+[a-z]?)\s+(?:Foil\s+)?NM$/i.exec(title);
    const heroesCode = /^(.+?)\s+(\d+[a-z]?)\s+[MRUC]\s+([a-z0-9]{2,6})\s*-\s*(?:Foil\s+)?NM$/i.exec(title);
    const mana = /^(?:\[Foil\]\s*)?(.+?)\s+\(([a-z0-9]+)\s+#([a-z0-9]+)\)$/i.exec(title);
    const bracket = /^(.+?)\s+\[([a-z0-9]+)\s*-\s*([a-z0-9]+)\]$/i.exec(title);
    const numbered = /^(.+?)\s+((?:[a-z0-9]+-)?\d+[a-z]?)(?:\/\d+)?\s+\((.+?)\)\s*(?:-\s*(.+))?$/i.exec(title);
    const pipe = /^(.+?)\s+(\d+[a-z]?)\s+(?:Mythic(?: Rare)?|Rare|Uncommon|Common|Land)\s*\|\s*(.+)$/i.exec(title);
    const setOnly = /^(.+?)\s+\[([^\]]+)\]$/.exec(title);
    const training = /^MTG\s*-\s*(.+?)\s+(\d+)\/\d+\s*-\s*(.+?)\s+(?:Mythic|Rare|Uncommon|Common)\s+English(?:\s+(?:NM|LP|MP))?$/i.exec(title);
    const rarityCode = /^Magic The Gathering(?: Marvel| Avatar)?\s*-\s*(.+?)\s+[MRUC]\s+(\d+)\s+([a-z]{2,6})\*?(?:\s+.*)?$/i.exec(title);
    const codeLast = /^Magic The Gathering\s*-\s*(.+?)\s+[MRUC]\s+(\d+)\s+Non[ -]?Foil\s+([a-z]{2,6})$/i.exec(title);
    const commander = /^MTG\s+(.+?)\s+(Commander:\s+.+?)\s+#(\d+)\s+.*$/i.exec(title);
    const hashSet = /^MTG\s*-\s*(.+?)\s+#(\d+)\s+(.+?)\s+NM$/i.exec(title);
    const coded = /^(?:Wizards of the Coast\s+)?MTG\s+(.+?)\s+(?:Legendary Land\s+)?(?:Foil\s+)?(?:Mythic|Rare|Uncommon|Common)\s+([a-z0-9]{2,6})\s+(\d+)\s+English$/i.exec(title);
    if (heroes) [,name,set,number] = heroes;
    else if (heroesCode) [,name,number,code] = heroesCode;
    else if (mana) [,name,code,number] = mana;
    else if (bracket) [,name,code,number] = bracket;
    else if (numbered) [,name,number,set] = numbered;
    else if (pipe) [,name,number,set] = pipe;
    else if (training) [,name,number,set] = training;
    else if (coded) [,name,code,number] = coded;
    else if (rarityCode) [,name,number,code] = rarityCode;
    else if (codeLast) [,name,number,code] = codeLast;
    else if (commander) [,name,set,number] = commander;
    else if (hashSet) [,name,number,set] = hashSet;
    else if (setOnly) [,name,set] = setOnly;
    const promoPack = set ? /^Promo Pack:\s*(.+)$/i.exec(set) : null;
    if (promoPack && number && /^\d+p?$/i.test(number)) {
      set = `${promoPack[1]} Promos`;
      if (!/p$/i.test(number)) number += "p";
    }
    // Language and finish annotations can sit between the name and the collector
    // number ("Fracture JP Alternate Art Silver Scroll Foil 195 (Set)"). They are
    // not part of the name; the language is still detected from the whole title.
    if (numbered) {
      name = name!
        .replace(/\s+(?:JP|Japanese)\s+Alternate\s+Art(?:\s+Silver\s+Scroll)?(?:\s+Foil)?/gi, "")
        .replace(/\s+Silver\s+Scroll\s+Foil/gi, "")
        .replace(/\s+Alternate\s+Art/gi, "");
    }
    if (name && number && /^\d+$/.test(number)) {
      const duplicate = new RegExp("\\s+0*" + Number(number) + "$");
      name = name.replace(duplicate, "");
    }
    if (!name || (!code && !set)) return null;
    // In numbered catalogue titles the finish follows the set. "Etched
    // Cornfield" is a card name, not evidence of an etched finish.
    const finishText = numbered ? numbered[4] ?? "" : title;
    const finish = /non[ -]?foil/i.test(finishText) ? "nonfoil" : /\betched\b/i.test(finishText) ? "etched" : /\bfoil\b/i.test(finishText) ? "foil" : null;
    return { cardName: stripVariant(name.replace(/\s*\(\d+\)/g, "").replace(/\s*- Full Art$/i, "").replace(/\s*\(Surgefoil\)/i, "")),
      setCode: code?.toLowerCase() ?? null, setName: set ?? null,
      collectorNumber: number?.replace(/^0+(?=\d)/, "") ?? null,
      titleFoil: finish === null ? null : finish !== "nonfoil", titleFinish: finish,
      treatment: extractTreatment(title) ?? null };
  }
  if (format === "collector-set-title") {
    const foreign = /^(.+?)\s+\((?:JP|Japanese) Alternate Art\)\s+(.+?)\s+Magic(?:: The Gathering)?\s*(Foil)?\s*NM$/i.exec(title);
    if (foreign) return { cardName: foreign[1], setCode: null, setName: foreign[2],
      collectorNumber: null, titleFoil: Boolean(foreign[3]), titleFinish: foreign[3] ? "foil" : "nonfoil",
      treatment: "showcase" };
  }
  if (format === "collector-set-title") {
    // Collector first, optional treatment parentheticals, then the set and code:
    // "Sephiroth, Fabled SOLDIER (0317) (Borderless) - FINAL FANTASY (FIN)".
    // Read before the treatment-only rule, which would otherwise treat
    // "(Borderless)" as the collector slot and drop the real number.
    const numberedAlternate = /^(.+?)\s+\((\d+[a-z]?)\)((?:\s+\([^()]*\))*)\s+-\s+(.+?)\s+\(([a-z0-9]{2,6})\)$/i.exec(title);
    if (numberedAlternate) {
      const extras = multipleTreatments
        ? [...title.slice(0, title.lastIndexOf(" - ")).matchAll(/\(([^()]*)\)/g)].map((m) => m[1]).join(" ")
        : numberedAlternate[3] ?? "";
      const finish = /non[ -]?foil/i.test(extras) ? "nonfoil" : /etched/i.test(extras) ? "etched" : /foil/i.test(extras) ? "foil" : "nonfoil";
      return { cardName: stripVariant(numberedAlternate[1].split(" - ").at(-1)!), setCode: numberedAlternate[5].toLowerCase(),
        setName: numberedAlternate[4], collectorNumber: numberedAlternate[2].replace(/^0+(?=\d)/, ""),
        titleFoil: finish !== "nonfoil", titleFinish: finish, treatment: extractTreatment(title) ?? null };
    }
  }
  if (format === "collector-set-title") {
    if (multipleTreatments) {
      // Urban Empire also puts a collector after treatment brackets, or omits
      // brackets altogether: "Name - Zendikar (ZEN)".
      const dashAt = title.lastIndexOf(" - ");
      const left = dashAt < 0 ? null : /^(.+?)((?:\s+\([^()]*\))*)$/i.exec(title.slice(0, dashAt));
      const right = dashAt < 0 ? null : /^(.+?)\s+\(([a-z0-9]{2,6})\)$/i.exec(title.slice(dashAt + 3));
      if (left && right) {
        const extras = left[2] ?? "";
        const number = /\((\d+[a-z]?)\)/i.exec(extras)?.[1];
        const finish = /non[ -]?foil/i.test(extras) ? "nonfoil" : /etched/i.test(extras) ? "etched" : /foil/i.test(extras) ? "foil" : "nonfoil";
        return { cardName: stripVariant(left[1].split(" - ").at(-1)!), setCode: right[2].toLowerCase(),
          setName: right[1], collectorNumber: number?.replace(/^0+(?=\d)/, "") ?? null,
          titleFoil: finish !== "nonfoil", titleFinish: finish, treatment: extractTreatment(title) ?? null };
      }
    }
    const alternate = multipleTreatments
      ? /^(.+?)\s+((?:\([^()]*\)\s*)+)\s*-\s+(.+?)\s+\(([a-z0-9]{2,6})\)$/i.exec(title)
      : /^(.+?)\s+\(([^()]*)\)\s+-\s+(.+?)\s+\(([a-z0-9]{2,6})\)$/i.exec(title);
    if (alternate && !/^\d+[a-z]?$/i.test(alternate[2])) {
      const name = alternate[1].split(" - ").at(-1)!;
      const finish = /non[ -]?foil/i.test(alternate[2]) ? "nonfoil" : /etched/i.test(alternate[2]) ? "etched" : /foil/i.test(alternate[2]) ? "foil" : "nonfoil";
      return { cardName: stripVariant(name), setCode: alternate[4].toLowerCase(),
        setName: alternate[3], collectorNumber: null, titleFoil: finish !== "nonfoil",
        titleFinish: finish, treatment: extractTreatment(title) ?? null };
    }
  }
  if (format === "collector-set-title") {
    // "Ran and Shaw (Borderless) 325 Avatar: The Last Airbender Magic: The
    // Gathering NM" — the collector sits between the treatment and the set.
    const named = /^(.+?)\s+\((borderless|showcase|extended art)(?: foil)?\)\s+(?:(\d+[a-z]?)\s+)?(.+?)\s+Magic(?:: The Gathering)?\s*(Foil)?\s*(?:NM)?$/i.exec(title);
    if (named) {
      const foil = Boolean(named[5]) || /\(.*foil.*\)/i.test(title);
      return { cardName: stripVariant(named[1]), setCode: null, setName: named[4],
        collectorNumber: named[3]?.replace(/^0+(?=\d)/, "") ?? null,
        titleFoil: foil, titleFinish: foil ? "foil" : "nonfoil",
        treatment: extractTreatment(title) ?? null };
    }
  }
  let name: string | undefined;
  let set: string | undefined;
  let code: string | undefined;
  let number: string | undefined;
  let suffix = "";

  if (format === "pipe-printing") {
    const parts = title.split("|").map((part) => part.trim());
    if (parts.length < 3) return null;
    [name, set, number] = parts;
    suffix = parts.slice(3).join(" ");
  } else if (format === "bracket-code") {
    const match = /^MTG\s+(.+?)\s+\[([a-z0-9]{2,6})\s+(\d+[a-z]?)\]\s*(.*)$/i.exec(title);
    if (match) [, name, code, number, suffix] = match;
  } else if (format === "variant-code") {
    const match = /^([a-z0-9]{2,6})\s+(\d+[a-z]?)\s*(.*)$/i.exec(product.variants[0]?.title ?? "");
    if (match && product.variants.length === 1) {
      name = title;
      [, code, number, suffix] = match;
    }
  } else if (format === "collector-set-title") {
    const bracket = /^(.+?)\s+\((\d+[a-z]?)\)\s+\(([^()]+)\)$/i.exec(title);
    const dash = /^(.+?)\s+\((\d+[a-z]?)\)(.*?)\s+-\s+(.+?)\s+\(([a-z0-9]{2,6})\)$/i.exec(title);
    const game = /^(.+?)\s+(\d+[a-z]?)\s+(?:(?:mythic(?: rare)?|rare|uncommon|common)\s+)?(.+?)\s+Magic: The Gathering(?:\s+NM)?$/i.exec(title);
    if (bracket) [, name, number, set] = bracket;
    else if (dash) [, name, number, suffix, set, code] = dash;
    else if (game) [, name, number, set] = game;
  }
  if (!name || !number || (!set && !code)) return null;

  const titleFinish = /\bnon[ -]?foil\b/i.test(suffix) ? "nonfoil"
    : /\betched\b/i.test(suffix) ? "etched"
    : /\bfoil\b/i.test(suffix) ? "foil" : null;
  return {
    cardName: stripVariant(name),
    setCode: code?.toLowerCase() ?? null,
    setName: set ?? null,
    collectorNumber: number.replace(/^0+(?=\d)/, ""),
    titleFoil: titleFinish === null ? null : titleFinish !== "nonfoil",
    titleFinish,
    treatment: extractTreatment(title) ?? null,
  };
}

/** Resolve the printing language from variant metadata, SKU, or title. */
/**
 * Phyrexian script is a printing language, not a card-name word. It only counts as
 * a parenthetical marker — "Swamp (Phyrexian)" is the Phyrexian-language print,
 * while "Phyrexian Arena" is an ordinary English card whose name contains the word.
 */
function titleLanguage(product: ShopifyProduct): string | null {
  if (/\b(?:JP|Japanese)\b/i.test(product.title)) return "ja";
  if (/\(\s*phyrexian\s*\)/i.test(product.title)) return "phyrexian";
  return null;
}

export function variantLanguage(product: ShopifyProduct, variant: ShopifyVariant): string {
  const axis = product.options.findIndex(({ name }) => /^language$/i.test(name));
  const language = [variant.option1, variant.option2, variant.option3][axis];
  // The locale must be alphabetic: "MTG-EN-SOS-85-NO-1" is language en, not the
  // collector number 85 that a \w locale group would capture.
  const skuLocale = /-([A-Za-z]{2,3})-(?:NO|NF|FO|F|FOIL|ETCHED)-\d+$/i.exec(variant.sku ?? "")?.[1]
    ?? /^MTG-([A-Z]{2})-[A-Z0-9]{2,6}-\d/i.exec(variant.sku ?? "")?.[1];
  const value = language ?? skuLocale ?? titleLanguage(product) ?? "en";
  return normaliseLanguage(value) ?? "en";
}

export function isNonEnglishVariant(product: ShopifyProduct, variant: ShopifyVariant): boolean {
  return variantLanguage(product, variant) !== "en";
}
