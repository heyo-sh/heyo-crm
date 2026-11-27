import { redirect } from "react-router";

/**
 * There is no front page: the CRM is the panel. A visitor to `/` is sent
 * there, and the panel decides what to show — the register screen on an
 * empty installation, sign-in otherwise, the clients after that.
 */
export function loader() {
  return redirect("/api/heyo-crm/admin");
}

export default function Home() {
  return null;
}
