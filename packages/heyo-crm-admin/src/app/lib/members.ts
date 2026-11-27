import type { CrmMember } from "@heyo-sh/heyo-crm/types";
import { useEffect, useState } from "react";

import { api } from "./api";

/**
 * The team, by name, for every team member control on the screen.
 *
 * `GET /members` once per minute at most, shared by however many fields
 * and filter rows ask: a card with three team member fields is one
 * request, not three. A salesperson may read it as well as an
 * administrator — a form that names a colleague has to say who they are —
 * and it holds the active accounts only, which are the people a field may
 * be set to. Somebody deactivated is still named where a record holds
 * them, from the record's own lookup table. The Team screen forgets the
 * list when it changes somebody, so the next control asks again.
 */
let cache: { at: number; members: Promise<CrmMember[]> } | null = null;
const freshFor = 60_000;

function load(): Promise<CrmMember[]> {
  if (cache && Date.now() - cache.at < freshFor) return cache.members;
  const members = api
    .get<{ members: CrmMember[] }>("/members")
    .then((result) => result.members)
    .catch(() => {
      // Nobody to offer is a control with only "nobody" in it; the save
      // is still checked by the engine. Asked again next time.
      cache = null;
      return [] as CrmMember[];
    });
  cache = { at: Date.now(), members };
  return members;
}

export function forgetMembers(): void {
  cache = null;
}

export function useMembers(enabled = true): CrmMember[] {
  const [members, setMembers] = useState<CrmMember[]>([]);
  useEffect(() => {
    if (!enabled) return;
    let current = true;
    void load().then((list) => {
      if (current) setMembers(list);
    });
    return () => {
      current = false;
    };
  }, [enabled]);
  return members;
}
