import type { Metadata } from "next";
import { EmailButton } from "./EmailButton";

export const metadata: Metadata = {
  title: "Contact — MTGMarket",
  description: "Report bugs, missing stores, or wrong prices on MTGMarket.",
};

export default function ContactPage() {
  return (
    <div className="max-w-2xl mx-auto py-8 space-y-8">
      <header>
        <h1 className="text-3xl font-bold text-cream mb-3">Contact & Feedback</h1>
        <p className="text-cream-dim leading-relaxed">
          Found a wrong price, want a store added, or have a suggestion? Send me an email.
        </p>
      </header>

      <div className="space-y-3">
        <EmailButton />
        <p className="text-cream-dim leading-relaxed">
          For price reports, please include the card, printing, store and a link if possible.
        </p>
      </div>

      <p className="text-cream-dim text-sm">
        Response times vary as this is a solo side project. Email is the best way to get in touch.
      </p>
    </div>
  );
}
