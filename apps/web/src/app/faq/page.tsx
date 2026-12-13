import type { Metadata } from "next";
import FaqContent from "./FaqContent";

export const metadata: Metadata = {
  title: "FAQ — MTGMarket",
  description: "Frequently asked questions about MTGMarket.",
};

export default function FaqPage() {
  return <FaqContent />;
}
