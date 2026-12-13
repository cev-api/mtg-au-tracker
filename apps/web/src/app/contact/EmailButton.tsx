"use client";

/**
 * The contact address is stored base64-encoded (and split) so it never appears in the
 * rendered HTML or the source as a plain address — bots that harvest `x@y` find nothing.
 * Clicking opens the user's mail app.
 */
const ADDRESS_PARTS = ["c3VwcG9ydE", "BtdGdtYXJrZXQubmV0"]; // support@mtgmarket.net
const SUBJECT = "MTGMarket feedback";

function openMail() {
  const address = atob(ADDRESS_PARTS.join(""));
  window.location.href = `mailto:${address}?subject=${encodeURIComponent(SUBJECT)}`;
}

export function EmailButton({
  variant = "button",
  label = "Email us",
}: {
  variant?: "button" | "link";
  label?: string;
}) {
  return (
    <button
      type="button"
      onClick={openMail}
      className={
        variant === "link"
          ? "text-accent hover:underline"
          : "inline-flex items-center justify-center rounded-lg bg-cta px-4 py-2 text-sm font-medium text-cream transition-colors hover:bg-price"
      }
    >
      {label}
    </button>
  );
}
