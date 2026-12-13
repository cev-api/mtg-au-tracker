import { describe, expect, it } from "vitest";
import { parseCatalogueTitle } from "./catalogue.js";
import type { ShopifyProduct } from "../shopify-types.js";

const listing = (title: string, description: string): ShopifyProduct => ({
  id: 1, title, handle: "example", description, product_type: "Magic: The Gathering Singles", tags: ["magic-the-gathering", "singles"], options: [],
  variants: [{ id: 1, title: "Default Title", sku: "CS-TSCBDS", price: "7.00", available: true,
    option1: "Default Title", option2: null, option3: null, inventory_quantity: 0 }],
});

const waterCrystal = "The Water Crystal<br>85 FINAL FANTASY<br><br>Rare<br>NM<br><br>Please view images for card quality.";
const nazgul = "Nazgul (0332)<br>332 Universes Beyond: The Lord of the Rings: Tales of Middle-earth<br><br>Uncommon<br>NM<br><br>Please view images.";
const sleight = "Sleight of Hand<br>22 Secrets of Strixhaven: Mystical Archive<br>Foil<br>Uncommon<br>NM<br><br>Please view images.";
const mirko = "Mirko Vosk, Mind Drinker<br>85 Dragon's Maze<br><br>Rare<br>MP<br>Please view images.";

describe("AWNO description printing titles", () => {
  it("takes the set name and stated condition from the description", () => {
    expect(parseCatalogueTitle(listing("THE WATER CRYSTAL 85 RARE", waterCrystal), "description-printing")).toMatchObject({
      cardName: "The Water Crystal", setName: "FINAL FANTASY", collectorNumber: "85", condition: "NM", titleFinish: "nonfoil",
    });
    expect(parseCatalogueTitle(listing("NAZGUL (0332) 332 UNCOMMON", nazgul), "description-printing")).toMatchObject({
      cardName: "Nazgul", setName: "Universes Beyond: The Lord of the Rings: Tales of Middle-earth", collectorNumber: "332",
    });
  });

  it("reads foil from the description and keeps a non-NM condition", () => {
    expect(parseCatalogueTitle(listing("SLEIGHT OF HAND 22 UNCOMMON FOIL", sleight), "description-printing"))
      .toMatchObject({ titleFinish: "foil", titleFoil: true, setName: "Secrets of Strixhaven: Mystical Archive" });
    expect(parseCatalogueTitle(listing("MIRKO VOSK, MIND DRINKER 85 RARE MAGIC: THE GATHERING", mirko), "description-printing"))
      .toMatchObject({ cardName: "Mirko Vosk, Mind Drinker", setName: "Dragon's Maze", collectorNumber: "85", condition: "MP" });
  });

  it("refuses non-English stock and products without a set, collector or condition", () => {
    expect(parseCatalogueTitle(listing("RAKDOS'S RETURN 188 MYTHIC MAGIC: THE GATHERING NON-ENGLISH", "Rakdos's Return<br>188 Return to Ravnica<br><br>Mythic<br>NM"), "description-printing")).toBeNull();
    expect(parseCatalogueTitle(listing("CHARCOAL DIAMOND UNCOMMON MAGIC: THE GATHERING", "Charcoal Diamond<br><br>Uncommon<br>NM"), "description-printing")).toBeNull();
    expect(parseCatalogueTitle(listing("CRATER'S CLAWS 106 RARE", "Crater's Claws<br>106<br><br>Rare<br>NM"), "description-printing")).toBeNull();
    expect(parseCatalogueTitle(listing("CRATER'S CLAWS 106 RARE", "Crater's Claws<br>106 Zendikar<br><br>Rare"), "description-printing")).toBeNull();
    expect(parseCatalogueTitle(listing("CRATER'S CLAWS 106 RARE", ""), "description-printing")).toBeNull();
  });

  // The finish is a structured field, not a word anywhere in the text. "Foil" is a
  // Mercadian Masques rare, and the word also appears in ordinary prose.
  it("does not treat the card named Foil as a foil card", () => {
    expect(parseCatalogueTitle(listing("FOIL 90 RARE MAGIC: THE GATHERING", "Foil<br>90 Mercadian Masques<br><br>Rare<br>NM<br><br>Please view images."), "description-printing"))
      .toMatchObject({ cardName: "Foil", setName: "Mercadian Masques", collectorNumber: "90", titleFoil: false, titleFinish: "nonfoil" });
    // The same card, actually sold as foil, states the finish in its own field.
    expect(parseCatalogueTitle(listing("FOIL 90 RARE FOIL", "Foil<br>90 Mercadian Masques<br>Foil<br>Rare<br>NM"), "description-printing"))
      .toMatchObject({ cardName: "Foil", titleFoil: true, titleFinish: "foil" });
  });

  it("reads explicit nonfoil, etched and surge foil from the finish field only", () => {
    const parse = (title: string, description: string) => parseCatalogueTitle(listing(title, description), "description-printing");
    expect(parse("CRATER'S CLAWS 106 RARE NON-FOIL", "Crater's Claws<br>106 Zendikar<br>Non-Foil<br>Rare<br>NM"))
      .toMatchObject({ titleFoil: false, titleFinish: "nonfoil" });
    expect(parse("CRATER'S CLAWS 106 RARE ETCHED FOIL", "Crater's Claws<br>106 Zendikar<br>Etched Foil<br>Rare<br>NM"))
      .toMatchObject({ titleFoil: true, titleFinish: "etched" });
    expect(parse("CRATER'S CLAWS 106 RARE SURGE FOIL", "Crater's Claws<br>106 Zendikar<br>Surge Foil<br>Rare<br>NM"))
      .toMatchObject({ titleFoil: true, titleFinish: "foil" });
    // A treatment word in the title is not a finish.
    expect(parse("CRATER'S CLAWS (SHOWCASE) 106 RARE", "Crater's Claws<br>106 Zendikar<br><br>Rare<br>NM"))
      .toMatchObject({ cardName: "Crater's Claws", titleFoil: false, titleFinish: "nonfoil" });
  });
});
