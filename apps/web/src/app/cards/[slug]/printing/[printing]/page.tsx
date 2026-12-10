export const revalidate = 3600;

// Generated on each printing's first visit, then served from the hourly ISR cache.
export function generateStaticParams() { return []; }

import { CardPageContent, cardPageMetadata } from "../../card-page";

export async function generateMetadata({
  params,
}: {
  params: Promise<{ slug: string; printing: string }>;
}) {
  return cardPageMetadata({ params });
}

/**
 * The scoped twin of the card page. `cardHref()` links here directly and middleware
 * redirects legacy `?printing=` links to it, so the server-rendered prices, image and
 * set line already belong to the selected printing instead of painting every printing
 * first and narrowing after hydration.
 */
export default async function PrintingPage({
  params,
}: {
  params: Promise<{ slug: string; printing: string }>;
}) {
  const { slug, printing } = await params;
  return <CardPageContent slug={slug} initialPrintingId={printing} />;
}
