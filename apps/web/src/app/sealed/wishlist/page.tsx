import { redirect } from "next/navigation";

export const dynamic = "force-dynamic";

/** Kept so old links land on the sealed section of the Want List. */
export default function SealedWishlistPage() {
  redirect("/want-list#sealed-want-list");
}
