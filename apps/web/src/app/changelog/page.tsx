import { redirect } from "next/navigation";

export default function ChangelogPage() {
  redirect("https://github.com/cev-api/mtg-au-tracker/commits");
}
