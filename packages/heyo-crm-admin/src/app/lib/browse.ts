import type { PanelModel } from "@heyo-sh/heyo-crm/types";
import { useCallback, useEffect, useRef, useState } from "react";

import { api } from "./api";
import { apiPath, panelPath } from "./models";
import { useRouter } from "./router";

/**
 * The list a record was opened from, so the record can step to its
 * neighbours: **Previous** and **Next** on the card, in the order and
 * under the filters of the table the person came from.
 *
 * The table writes it down when a row is opened — the query that made
 * the rows (search, filters, owner, view, sort), the ids of the page on
 * screen and where that page starts — and the card reads it back. Kept in
 * `sessionStorage`, one entry per tab: a reload of the card keeps its
 * place, a second tab browses a list of its own, and nothing outlives
 * the tab. A card reached some other way (⌘K, a link on Home) has no
 * list behind it and shows no stepping at all, rather than inventing one.
 *
 * The ids are a snapshot, extended a page at a time as the stepping walks
 * past them, so a record whose edit moves it in the sort (the default is
 * "recently updated") or out of the filter does not make Next skip or
 * repeat one: the next record is the next one *as the list was shown*.
 * A page fetched later overlaps the ids already known and is deduplicated,
 * which absorbs a few records leaving the result in between.
 */
export interface Browse {
  /** The model's slug: a context is only ever read by its own model's card. */
  model: string;
  /** The list's panel path with its query string, where the trail goes back to. */
  list: string;
  /** What the table asked the engine for, without the paging. */
  query: Record<string, string | number | boolean>;
  /** The ids known, in the list's order, starting at `offset`. */
  ids: string[];
  offset: number;
  /** The size of the whole result when the table counted it. */
  total: number | null;
}

const storageKey = "heyo-crm:browse";
const pageSize = 25;

export function rememberBrowse(browse: Browse): void {
  try {
    window.sessionStorage.setItem(storageKey, JSON.stringify(browse));
  } catch {
    // Storage can be full or disabled; the card simply has no stepping.
  }
}

function recall(model: string, id: string): Browse | null {
  try {
    const raw = window.sessionStorage.getItem(storageKey);
    if (!raw) return null;
    const browse = JSON.parse(raw) as Browse;
    if (browse.model !== model || !Array.isArray(browse.ids)) return null;
    return browse.ids.includes(id) ? browse : null;
  } catch {
    return null;
  }
}

export interface Stepper {
  /** 1-based, in the whole result. */
  position: number;
  total: number | null;
  /** The list, for the trail. */
  list: string;
  hasPrevious: boolean;
  hasNext: boolean;
  /** A neighbour is being fetched. */
  busy: boolean;
  previous: () => void;
  next: () => void;
}

/**
 * Previous and next for the record on screen, or `null` when it was not
 * opened from a list. `J` and `K` step as well, away from text fields.
 */
export function useBrowse(model: PanelModel, id: string | null): Stepper | null {
  const { navigate } = useRouter();
  const [browse, setBrowse] = useState<Browse | null>(() => (id ? recall(model.slug, id) : null));
  const [busy, setBusy] = useState(false);

  const index = browse && id ? browse.ids.indexOf(id) : -1;
  const position = browse && index >= 0 ? browse.offset + index : -1;
  const total = browse?.total ?? null;
  const hasPrevious = position > 0;
  const hasNext =
    browse !== null &&
    index >= 0 &&
    (index + 1 < browse.ids.length || (total !== null && position + 1 < total));

  const step = useCallback(
    async (direction: 1 | -1) => {
      if (!browse || !id || busy) return;
      let current = browse;
      let target = current.ids[current.ids.indexOf(id) + direction];
      if (target === undefined) {
        setBusy(true);
        try {
          current = await extend(model, current, direction);
        } catch {
          return;
        } finally {
          setBusy(false);
        }
        target = current.ids[current.ids.indexOf(id) + direction];
      }
      if (target === undefined) return;
      rememberBrowse(current);
      setBrowse(current);
      navigate(`${panelPath(model)}/${target}`);
    },
    [browse, id, busy, model, navigate],
  );

  // `J`/`K`, as in a mail client: only when the key would not be typing.
  const latest = useRef(step);
  latest.current = step;
  useEffect(() => {
    if (!browse) return;
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.metaKey || event.ctrlKey || event.altKey) return;
      const key = event.key.toLowerCase();
      if (key !== "j" && key !== "k") return;
      if (typing(event.target)) return;
      event.preventDefault();
      void latest.current(key === "j" ? 1 : -1);
    };
    window.addEventListener("keydown", onKeyDown);
    return () => window.removeEventListener("keydown", onKeyDown);
  }, [browse]);

  if (!browse || index < 0) return null;
  return {
    position: position + 1,
    total,
    list: browse.list,
    hasPrevious,
    hasNext,
    busy,
    previous: () => void step(-1),
    next: () => void step(1),
  };
}

/** One more page of the list, in the direction of travel, merged into what is known. */
async function extend(model: PanelModel, browse: Browse, direction: 1 | -1): Promise<Browse> {
  const known = new Set(browse.ids);
  // Forward, from a little before the end of what is known: records that
  // left the result meanwhile shift the rest up, and the overlap catches
  // the ones that would otherwise be skipped.
  const overlap = Math.min(browse.ids.length, 5);
  const offset =
    direction === 1
      ? browse.offset + browse.ids.length - overlap
      : Math.max(0, browse.offset - pageSize);
  const limit = direction === 1 ? pageSize + overlap : browse.offset - offset;
  if (limit <= 0) return browse;
  const page = await api.get<{ records: { id: unknown }[]; total: number | null }>(apiPath(model), {
    query: { ...browse.query, limit, offset, count: true },
  });
  const fresh = page.records.map((record) => String(record.id)).filter((id) => !known.has(id));
  const total = page.total ?? browse.total;
  if (direction === 1) return { ...browse, ids: [...browse.ids, ...fresh], total };
  return {
    ...browse,
    ids: [...fresh, ...browse.ids],
    offset: Math.max(0, browse.offset - fresh.length),
    total,
  };
}

/** Whether a key pressed here belongs to something else: a field, a list, a dialog. */
function typing(target: EventTarget | null): boolean {
  if (!(target instanceof HTMLElement)) return false;
  if (target.isContentEditable) return true;
  if (target.closest('[role="dialog"], [role="alertdialog"], [role="menu"], [role="listbox"]'))
    return true;
  const tag = target.tagName;
  if (tag === "INPUT" || tag === "TEXTAREA" || tag === "SELECT") return true;
  const role = target.getAttribute("role");
  return role === "combobox" || role === "listbox" || role === "option" || role === "menuitem";
}
