import { redirect } from "next/navigation";

/** Ask became the agent. Old links and bookmarks still arrive here. */
export default function AskPage() {
  redirect("/app/agent");
}
