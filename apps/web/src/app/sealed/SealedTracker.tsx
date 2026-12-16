"use client";

import { useEffect } from "react";
import { track, type AnalyticsEvents } from "@/lib/analytics";
import { useAffiliate } from "@/app/AffiliateContext";
import { applyAffiliateParams, buildCustomId } from "@/lib/affiliate";

export function SealedSearchTracker({
  active,
  payload,
}: {
  active: boolean;
  payload: AnalyticsEvents["sealed-search"];
}) {
  const key = JSON.stringify(payload);
  useEffect(() => {
    if (!active) return;
    track("sealed-search", JSON.parse(key) as AnalyticsEvents["sealed-search"]);
  }, [active, key]);
  return null;
}

export function SealedProductViewTracker({
  payload,
}: {
  payload: AnalyticsEvents["sealed-product-view"];
}) {
  const key = JSON.stringify(payload);
  useEffect(() => {
    track("sealed-product-view", JSON.parse(key) as AnalyticsEvents["sealed-product-view"]);
  }, [key]);
  return null;
}

export function SealedStoreLink({
  href,
  storeId,
  product,
  productId,
  price,
  className,
}: {
  href: string;
  storeId: string;
  product: string;
  productId?: string;
  price: number;
  className?: string;
}) {
  const { campaignId, rotationId } = useAffiliate();
  const resolvedHref = applyAffiliateParams(href, storeId, {
    campaignId,
    rotationId,
    customId: buildCustomId("sealed", productId),
  });

  return (
    <a
      className={className}
      href={resolvedHref}
      target="_blank"
      rel="noopener noreferrer"
      onClick={() =>
        track("store-click", {
          store: storeId,
          product,
          price,
          source: "sealed",
          ...(productId ? { productId } : {}),
        })
      }
      onAuxClick={(e) => {
        if (e.button === 1) {
          track("store-click", {
            store: storeId,
            product,
            price,
            source: "sealed",
            ...(productId ? { productId } : {}),
          });
        }
      }}
    >
      Visit store &#8599;
    </a>
  );
}
