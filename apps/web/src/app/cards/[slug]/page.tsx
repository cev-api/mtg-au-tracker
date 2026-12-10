export const revalidate = 3600;

// Generate each card on its first visit, then serve it from the hourly ISR cache.
export function generateStaticParams() { return []; }

import { CardPageContent, cardPageMetadata } from "./card-page";

export async function generateMetadata({
  params,
}: {
  params: Promise<{ slug: string }>;
}) {
  return cardPageMetadata({ params });
}

export default async function CardPage({
  params,
}: {
  params: Promise<{ slug: string }>;
}) {
  const { slug } = await params;
  return <CardPageContent slug={slug} initialPrintingId={null} />;
}
