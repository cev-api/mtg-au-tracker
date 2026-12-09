import { cache } from "react";
import { unstable_cache } from "next/cache";
import sql from "./client";

/** One indexed metadata lookup, shared within a render. No history or listing scan. */
export const getMarketGeneration = cache(
  async (key: "mechanics" | "market"): Promise<string | null> => {
    const [row] = await sql<{ generation: string }[]>`
    SELECT updated_at::text AS generation FROM market_reports WHERE kind='initialization' AND key=${key}
  `;
    return row?.generation ?? null;
  },
);

/** Never cache pre-initialization empty results. A completed refresh changes the key immediately. */
export function derivedCache<Args extends unknown[], Result>(
  kind: "market" | "mechanics" | "similar",
  query: (...args: Args) => Promise<Result>,
  key: string,
  revalidate: number,
) {
  const cached = unstable_cache(
    (generation: string, ...args: Args) => query(...args),
    [key],
    { revalidate },
  );
  return async (...args: Args): Promise<Result> => {
    const generation =
      kind === "similar"
        ? await Promise.all([
            getMarketGeneration("mechanics"),
            getMarketGeneration("market"),
          ]).then(([mechanics, market]) =>
            mechanics ? `${mechanics}|${market ?? "initializing"}` : null,
          )
        : await getMarketGeneration(kind);
    return generation ? cached(generation, ...args) : query(...args);
  };
}
