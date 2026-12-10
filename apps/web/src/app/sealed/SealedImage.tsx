"use client";

import { useRef, useState } from "react";

/** Shopify's CDN resizes from a query parameter; larger sources aren't stored. */
function enlargedImage(url: string): string {
  try {
    const parsed = new URL(url);
    if (/(^|\.)cdn\.shopify\.com$/.test(parsed.hostname) && !parsed.searchParams.has("width")) {
      parsed.searchParams.set("width", "1200");
    }
    return parsed.href;
  } catch {
    return url;
  }
}

/** Sealed product art with the same click-to-enlarge behaviour as the card page. */
export function SealedImage({ src, alt }: { src: string; alt: string }) {
  const lightbox = useRef<HTMLDialogElement>(null);
  const [open, setOpen] = useState(false);
  const large = enlargedImage(src);
  return (
    <>
      <button
        type="button"
        onClick={() => { lightbox.current?.showModal(); setOpen(true); }}
        aria-label={`View a larger image of ${alt}`}
        aria-haspopup="dialog"
        title="View larger image"
        className="block shrink-0 cursor-zoom-in rounded-xl border-0 bg-transparent p-0 focus-visible:outline focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-accent"
      >
        {/* eslint-disable-next-line @next/next/no-img-element */}
        <img
          src={src}
          alt={alt}
          loading="lazy"
          className="h-44 w-auto max-w-full rounded-xl object-contain shadow-lg shadow-black/40 sm:h-52"
        />
      </button>
      <dialog
        ref={lightbox}
        aria-label={`${alt} image`}
        onClose={() => setOpen(false)}
        onClick={(event) => { if (event.target === event.currentTarget) lightbox.current?.close(); }}
        className="m-auto max-h-[95dvh] w-[min(34rem,calc(100vw-2rem))] overflow-auto rounded-2xl border border-subtle bg-surface p-0 shadow-2xl backdrop:bg-black/80"
      >
        {open && (
          <button
            type="button"
            aria-label="Close enlarged image"
            onClick={() => lightbox.current?.close()}
            className="block w-full cursor-zoom-out border-0 bg-transparent p-0"
          >
            {/* eslint-disable-next-line @next/next/no-img-element */}
            <img src={large} alt={alt} className="block max-h-[90dvh] w-full rounded-xl object-contain" />
          </button>
        )}
      </dialog>
    </>
  );
}
