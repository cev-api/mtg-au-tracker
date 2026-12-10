"use client";

import { useState } from "react";

/**
 * A retailer's site icon, proxied through /api/store-icon so the page never hotlinks a
 * third-party origin and the response can be cached like our own. Falls back to the
 * store's initial when a store has no discoverable icon.
 */
export function StoreIcon({ storeId, name, size = 18 }: { storeId: string; name: string; size?: number }) {
  const [failed, setFailed] = useState(false);
  const initial = name.trim().charAt(0).toUpperCase() || "?";
  if (failed) {
    return (
      <span
        aria-hidden="true"
        className="grid shrink-0 place-items-center rounded-sm bg-muted text-[10px] font-semibold text-cream-dim"
        style={{ width: size, height: size }}
      >
        {initial}
      </span>
    );
  }
  return (
    // eslint-disable-next-line @next/next/no-img-element
    <img
      src={`/api/store-icon/${encodeURIComponent(storeId)}`}
      alt=""
      width={size}
      height={size}
      loading="lazy"
      className="shrink-0 rounded-sm object-contain"
      onError={() => setFailed(true)}
    />
  );
}
