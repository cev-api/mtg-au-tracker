import { describe,it,expect } from "vitest";
import type { ScrapedCard } from "@mtg-au/shared";
import { findPublishedFinishConflicts } from "./finish-audit.js";
describe("live source finish audit", () => {
  const offer: ScrapedCard = { rawName:"Rith",setName:"Invasion",setCode:null,collectorNumber:null,finish:"nonfoil",isFoil:false,
    price:"3.50",priceType:"sell",condition:"NM",inStock:true,sourceUrl:"https://s.test/products/rith?variant=1" };
  const published = { url:"https://s.test/products/rith",price:"3.50",condition:"NM",inStock:true,finish:"foil" };
  it("detects the reported Tabernacle class of nonfoil quote published as foil", () => {
    expect(findPublishedFinishConflicts([offer],[published])).toHaveLength(1);
  });
  it("does not guess when source prices changed or finishes share an identical quote", () => {
    expect(findPublishedFinishConflicts([{...offer,price:"4.00"}],[published])).toEqual([]);
    expect(findPublishedFinishConflicts([offer,{...offer,finish:"foil",isFoil:true}],[published])).toEqual([]);
    expect(findPublishedFinishConflicts([{...offer,unmatchedReason:"Conflicting SKU"}],[published])).toEqual([]);
  });
});
