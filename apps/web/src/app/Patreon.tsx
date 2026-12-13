import Image from "next/image";
import { Cookie } from "next/font/google";

const cookie = Cookie({ subsets: ["latin"], weight: ["400"] });

/** Support MTGMarket on Patreon. */
export function Patreon() {
  return (
    <a
      href="https://www.patreon.com/c/cevapi_dev"
      target="_blank"
      rel="noopener noreferrer"
      className="inline-flex h-7 shrink-0 items-center rounded-lg px-2.5 no-underline"
      style={{ backgroundColor: "#141518", color: "#ffffff", boxSizing: "border-box" }}
    >
      <Image src="/patreon-logo.svg" alt="" width={14} height={20} className="h-4 w-auto shrink-0" />
      <span className={`${cookie.className} ml-1.5 whitespace-nowrap text-[17px] leading-none`}>
        Support on Patreon
      </span>
    </a>
  );
}
