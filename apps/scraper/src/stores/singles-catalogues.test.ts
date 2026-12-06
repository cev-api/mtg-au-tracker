import { readFileSync } from "node:fs";
import { expect, it } from "vitest";
import { readCatalogue } from "./singles-catalogues.js";
const fixture = (file: string) => readFileSync(new URL("./fixtures/"+file, import.meta.url), "utf8");

it("reads Hothub stock, condition and the printing from the catalogue row", () => {
  const {offers} = readCatalogue("magic_hothub", fixture("magic-hothub-row.html"), "https://www.magiccards.com.au/single-cards");
  expect(offers[0]).toMatchObject({rawName:"Decimate",setCode:"blc",collectorNumber:"251",price:"0.50",condition:"NM",inStock:true});
});
it("reads Decked Out's printed SKU and AUD selling price", () => {
  const {offers} = readCatalogue("decked_out_gaming", fixture("decked-out-offer.html"), "https://www.deckedoutgaming.com/magic-singles");
  expect(offers[0]).toMatchObject({rawName:"Currency Converter",setCode:"frc",collectorNumber:"55",price:"0.45",inStock:true});
});
it("keeps Warhold's purchasable foil and normal variants distinct", () => {
  const {offers} = readCatalogue("warhold", fixture("warhold-offers.html"), "https://www.warhold.com.au/singles/mtg");
  expect(offers.map(o=>[o.collectorNumber,o.finish,o.price])).toEqual([["435","nonfoil","0.40"],["430","foil","0.47"],["430","nonfoil","0.43"]]);
  expect(new Set(offers.map(o=>o.sourceUrl)).size).toBe(3);
});
