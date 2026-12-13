import { describe, expect, it } from "vitest";
import { parseBeskarListingPage, parseBeskarProductPage, parseBeskarTitle } from "./beskarforge.js";

describe("Beskar Forge titles", () => {
  it("reads set, collector, treatment and set name", () => {
    expect(parseBeskarTitle("Inventors' Fair (Borderless) (EOS-021) - Edge of Eternities: Stellar Sights")).toMatchObject({
      cardName: "Inventors' Fair", setCode: "eos", collectorNumber: "21", setName: "Edge of Eternities: Stellar Sights", treatment: "borderless",
    });
    expect(parseBeskarTitle("Pain for All (EOE-151) - Edge of Eternities Foil")).toMatchObject({
      cardName: "Pain for All", setCode: "eoe", collectorNumber: "151", setName: "Edge of Eternities",
    });
    expect(parseBeskarTitle("Ragost, Deft Gastronaut (EOE-224) - Edge of Eternities")).toMatchObject({
      cardName: "Ragost, Deft Gastronaut", collectorNumber: "224",
    });
  });

  it("strips treatment phrases without eating a name's own parentheses", () => {
    expect(parseBeskarTitle("Traveling Chocobo - Borderless Chocobo Track Foil (FIN-568) - Final Fantasy")).toMatchObject({
      cardName: "Traveling Chocobo", setCode: "fin", treatment: "borderless",
    });
    expect(parseBeskarTitle("Erase (Not the Urza's Legacy One) (ULG-027) - Urza's Legacy")).toMatchObject({
      cardName: "Erase (Not the Urza's Legacy One)", collectorNumber: "27",
    });
  });

  it("rejects a title without a set and collector number", () => {
    expect(parseBeskarTitle("Magic the Gathering Booster Box")).toBeNull();
  });
});

describe("Beskar Forge pages", () => {
  it("reads tile price, availability and finish badge", () => {
    const html = `<main><p>337 results</p><div class="group flex h-full flex-col">
      <a href="/product/thrumming-hivepool-eoe-247-edge-of-eternities"><div>Thrumming Hivepool (EOE-247) - Edge of Eternities</div></a>
      <div><span>$2.50</span><p>3 available</p><span>Non-Foil</span><span>Rare</span></div></div>
      <div class="group flex h-full flex-col">
      <a href="/product/starfield-vocalist-eoe-078-edge-of-eternities-foil"><div>Starfield Vocalist (EOE-078) - Edge of Eternities Foil</div></a>
      <div><span>$6.00</span><p>1 available</p><span>Foil</span></div></div></main>`;
    expect(parseBeskarListingPage(html, "https://beskarforge.com.au")).toEqual([
      { href: "https://beskarforge.com.au/product/thrumming-hivepool-eoe-247-edge-of-eternities", title: "Thrumming Hivepool (EOE-247) - Edge of Eternities", price: "2.50", available: 3, finish: "nonfoil" },
      { href: "https://beskarforge.com.au/product/starfield-vocalist-eoe-078-edge-of-eternities-foil", title: "Starfield Vocalist (EOE-078) - Edge of Eternities Foil", price: "6.00", available: 1, finish: "foil" },
    ]);
  });

  it("reads the rendered condition and links the other in-stock conditions", () => {
    const html = `<main><h1>Flare of Fortitude (Borderless) (SDS-002) - Star Trek: Stardates</h1>
      <span>$4.50</span><p>3 available</p>
      <a class="bg-black text-white" href="/product/flare-sds-002?Condition=Near+Mint">Near Mint</a>
      <a class="border" href="/product/flare-sds-002?Condition=Lightly+Played">Lightly Played</a>
      <span aria-disabled="true">Moderately Played</span></main>`;
    expect(parseBeskarProductPage(html, "https://beskarforge.com.au/product/flare-sds-002")).toMatchObject({
      title: "Flare of Fortitude (Borderless) (SDS-002) - Star Trek: Stardates", price: "4.50", available: 3,
      offers: [
        { condition: "NM", active: true, url: "https://beskarforge.com.au/product/flare-sds-002?Condition=Near+Mint" },
        { condition: "LP", active: false, url: "https://beskarforge.com.au/product/flare-sds-002?Condition=Lightly+Played" },
      ],
    });
  });
});
