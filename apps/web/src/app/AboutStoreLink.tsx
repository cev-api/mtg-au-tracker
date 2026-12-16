"use client";

import { track } from "@/lib/analytics";

export function AboutStoreLink({
  href,
  storeId,
  title,
  className,
  children,
}: {
  href: string;
  storeId: string;
  title: string;
  className?: string;
  children: React.ReactNode;
}) {
  return (
    <a
      href={href}
      target="_blank"
      rel="noopener noreferrer"
      title={title}
      className={className}
      onClick={() => track("store-click", { store: storeId, source: "about" })}
      onAuxClick={(e) => {
        if (e.button === 1) track("store-click", { store: storeId, source: "about" });
      }}
    >
      {children}
    </a>
  );
}
