/**
 * SKU parsing shared by all Shopify title-format parsers.
 *
 * Three known SKU formats used by AU Shopify MTG stores:
 *
 * Format A — Good Games / Plenty of Games:
 *   {SET}-{COLLECTOR}-{LANG}-{FINISH}-{CONDITION_NUM}
 *   e.g. "MOC-381-EN-NF-1", "LTR-123-EN-F-2"
 *   FINISH: NF = non-foil; F, FO, FOIL = foil
 *
 * Format B — Gameology:
 *   MTG-{SET}-{COLLECTOR}-{RANDOM_SUFFIX}
 *   e.g. "MTG-TLA-336-01WREUQWQQ"
 *   Foil is determined from product tags instead.
 *
 * Format C — Mega Games:
 *   {SET}-{RARITY}-{COLOR}-{COLLECTOR}-{FINISH}
 *   e.g. "SOS-C-L-0267-N", "SOS-C-G-0162-F"
 *   FINISH: N = non-foil; F = foil.
 *
 * Format D — Archivum Custodio:
 *   AC-MTG-{SET}-{COLLECTOR}-{FINISH}-{SCRYFALL_ID_PREFIX}
 *   e.g. "AC-MTG-DSK-253-Nonfoil-66898970", "AC-MTG-PLST-CON-31-Foil-c438a6a7"
 *   FINISH: Nonfoil / Foil. The collector keeps its case — The List's "CON-31" is
 *   upper-case in Scryfall, promos' "165s" lower.
 */

export interface SkuData {
  setCode: string | null;
  collectorNumber: string | null;
  isFoil: boolean | null; // null = could not determine from SKU alone
}

const NON_FOIL_FINISHES = new Set(["NF", "NONFOIL", "NON-FOIL"]);

export type SkuFormat = "finish-prefixed-set-collector";

export function parseSkuData(sku: string | null | undefined, format?: SkuFormat): SkuData {
  if (!sku) return { setCode: null, collectorNumber: null, isFoil: null };

  const inventoryFinish = /^(?:MTG-\d+|undefined)-(NF|F|FOIL|ETCHED)-\d+$/i.exec(sku);
  if (inventoryFinish) return { setCode: null, collectorNumber: null, isFoil: inventoryFinish[1].toUpperCase() !== "NF" };

  // Play Mantis: DMR-122 / FDMR-122. Opt in: FIN is a real set, while FFIN means foil FIN.
  // Never infer this convention for another store's inventory identifiers.
  if (format === "finish-prefixed-set-collector") {
    const match = /^(F)?([A-Z0-9]{3})-(\d{1,4}[a-z]?)$/i.exec(sku);
    return match ? { setCode: match[2].toLowerCase(), collectorNumber: match[3].replace(/^0+(?=\d)/, "").toLowerCase(), isFoil: !!match[1] }
      : { setCode: null, collectorNumber: null, isFoil: null };
  }

  // Format A: SET-COLLECTOR-LANG-FINISH-CONDITION  e.g. "MOC-381-EN-NF-1"
  // Handles DFC collector numbers:  "MH3-244//244-EN-NF-1" (the //NNN part is ignored)
  // Handles letter-suffixed collector numbers: "PTHB-244S-EN-FO-1" (lowercased to "244s")
  const formatA = sku.match(/^([A-Z0-9]{2,6})-(\d{1,4}[a-zA-Z]?)(?:\/\/\d+)?-[A-Z]{2}-([A-Z-]+)-\d+$/i);
  if (formatA) {
    const finish = formatA[3].toUpperCase();
    return {
      setCode: formatA[1].toLowerCase(),
      collectorNumber: formatA[2].toLowerCase(),
      isFoil: !NON_FOIL_FINISHES.has(finish),
    };
  }

  // Promo Pack printings carry a trailing "p" on Scryfall: "PELD-239-PROMO-PACK-EN-NF-1"
  // is Throne of Eldraine Promos #239p, not the prerelease-stamped #239s the store
  // sells separately. Without this the number resolved to whatever printing held 239.
  const promoPack = /^([A-Z0-9]{2,6})-(\d{1,4}[a-z]?)-(?:PROMO-PACK|PPACK|PROMO)-[A-Z]{2}-(NF|FO|F|FOIL|ETCHED|NONFOIL)-\d+$/i.exec(sku);
  if (promoPack) {
    return { setCode: promoPack[1].toLowerCase(), collectorNumber: `${promoPack[2].toLowerCase()}p`,
      isFoil: !NON_FOIL_FINISHES.has(promoPack[3].toUpperCase()) };
  }

  // A marker word between the collector and the language is evidence for neither:
  // "PSSH-5-GUAY-EN-FO-1" is set PSSH, collector 5, foil.
  const marker = /^([A-Z0-9]{2,6})-(\d{1,4}[a-z]?)-[A-Z]{2,12}-[A-Z]{2}-(NF|FO|F|FOIL|ETCHED|NONFOIL)-\d+$/i.exec(sku);
  if (marker) {
    return { setCode: marker[1].toLowerCase(), collectorNumber: marker[2].toLowerCase(),
      isFoil: !NON_FOIL_FINISHES.has(marker[3].toUpperCase()) };
  }

  // ScryPOS with the card name where the collector number goes:
  // "MTG-EN-TRC-VINDICATE-001-NO-1". The set is exact evidence; the trailing number
  // is the store's own sequence and must not be read as a Scryfall collector number.
  const scryposNamed = /^MTG-[A-Z]{2}-([A-Z0-9]{2,6})-[A-Z][A-Z0-9-]*?-\d+-(NO|NF|FO|F|ETCHED)-\d+$/i.exec(sku);
  if (scryposNamed) {
    return { setCode: scryposNamed[1].toLowerCase(), collectorNumber: null,
      isFoil: !/^(NO|NF)$/i.test(scryposNamed[2]) };
  }

  // ScryPOS: MTG-LANG-SET-COLLECTOR-FINISH-CONDITION, e.g. MTG-EN-SOA-34-NO-1.
  // Some stores add a printing sub-number: MTG-EN-MH2-289-001-NO-1.
  const scrypos = /^MTG-[A-Z]{2}-([A-Z0-9]{2,6})-(\d+[a-z]?)(?:-\d+)?-(NO|NF|FO|F|ETCHED)-\d+$/i.exec(sku);
  if (scrypos) {
    return {
      setCode: scrypos[1].toLowerCase(),
      collectorNumber: scrypos[2].toLowerCase().replace(/^0+(?=\d)/, ""),
      isFoil: !/^(NO|NF)$/i.test(scrypos[3]),
    };
  }

  // Hololuck singles: MTG-SIN-SET-COLLECTOR, with an optional two-letter
  // treatment marker on the end ("MTG-SIN-TLA-349SC", "MTG-SIN-TLA-306BL").
  // Those markers are not part of Scryfall's collector number.
  const hololuck = /^MTG-SIN-([A-Z0-9]{2,6})-(\d{1,4})([a-z]?)(?:-?(?:BL|SC|EA|FA|SF|GF|RF))?$/i.exec(sku);
  if (hololuck) {
    return {
      setCode: hololuck[1].toLowerCase(),
      collectorNumber: (hololuck[2] + hololuck[3]).toLowerCase().replace(/^0+(?=\d)/, ""),
      isFoil: null,
    };
  }

  // StorePass places the finish before its random stock identifier.
  const storepass = /^MTG-([A-Z0-9]{2,6})-(\d{1,4}[a-z]?)-(NF|F|FOIL|ETCHED)-[A-Z0-9]+-\d+$/i.exec(sku);
  if (storepass) return { setCode: storepass[1].toLowerCase(), collectorNumber: storepass[2], isFoil: storepass[3].toUpperCase() !== "NF" };

  // The Card Cave: MTG-SET-COLLECTOR-FINISH-RANDOMSUFFIX, e.g.
  // "MTG-TMT-302-F-QGBASUIJ2Z". Format B below would match this and report
  // `isFoil: null`, which left every foil priced as a non-foil.
  const finishBeforeSuffix = /^MTG-([A-Z0-9]{2,6})-(\d{1,4}[a-z]?)-(NF|F|FO|FOIL|ETCHED)-[A-Z0-9]{6,}$/i.exec(sku);
  if (finishBeforeSuffix) {
    return {
      setCode: finishBeforeSuffix[1].toLowerCase(),
      collectorNumber: finishBeforeSuffix[2].toLowerCase().replace(/^0+(?=\d)/, ""),
      isFoil: !/^NF$/i.test(finishBeforeSuffix[3]),
    };
  }

  // Format B: MTG-SET-COLLECTOR-RANDOMSUFFIX  e.g. "MTG-TLA-336-01WREUQWQQ"
  const formatB = sku.match(/^MTG-([A-Z0-9]{2,6})-(\d{1,4}[a-z]?)-/i);
  if (formatB) {
    return {
      setCode: formatB[1].toLowerCase(),
      collectorNumber: formatB[2],
      isFoil: null,
    };
  }

  // Format C: SET-RARITY-TYPE-COLLECTOR-FINISH  e.g. "SOS-C-L-0267-N", "SOS-C-G-0162-F"
  // Used by Mega Games. RARITY and TYPE are 1-2 letters (e.g. "Bu" for Blue, "Bk" for Black).
  const formatC = sku.match(/^([A-Z0-9]{2,6})-[A-Z]{1,2}-[A-Z]{1,2}-(\d{1,4}[a-z]?)-([NF])$/i);
  if (formatC) {
    return {
      setCode: formatC[1].toLowerCase(),
      collectorNumber: String(parseInt(formatC[2], 10)),
      isFoil: formatC[3].toUpperCase() === "F",
    };
  }

  // Format D: AC-MTG-SET-COLLECTOR-FINISH-HEX  e.g. "AC-MTG-DSK-253-Nonfoil-66898970"
  // Format B is anchored on "MTG-", so it never claims these.
  const formatD = sku.match(/^AC-MTG-([A-Z0-9]{2,6})-(.+)-(nonfoil|foil|etched)-[0-9a-f]{8}$/i);
  if (formatD) {
    return {
      setCode: formatD[1].toLowerCase(),
      collectorNumber: formatD[2].replace(/^0+(?=\d)/, ""),
      isFoil: formatD[3].toLowerCase() !== "nonfoil",
    };
  }

  return { setCode: null, collectorNumber: null, isFoil: null };
}
