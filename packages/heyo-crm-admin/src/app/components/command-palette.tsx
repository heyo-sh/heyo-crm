import { Command, type CommandItem } from "@heyo-sh/heyo-ui";
import { IconHome, IconKey, IconMoon, IconPlus, IconSun } from "@tabler/icons-react";
import { useCallback, useEffect, useMemo, useRef, useState } from "react";

import { api } from "../lib/api";
import { recordTitle, singular } from "../lib/format";
import { useAsync, useDebounced } from "../lib/hooks";
import { iconFor } from "../lib/icons";
import { apiPath, dataModels, panelPath } from "../lib/models";
import { usePanel } from "../lib/panel";
import { useRouter } from "../lib/router";

/**
 * ⌘K: everything this installation has, in one list.
 *
 * The palette lists the places first — they are free, they come from
 * `GET /panel` and they are already the caller's own — and then asks the
 * API for records whose title matches what has been typed, across every
 * model that declares a title field and that this account may read.
 *
 * The search is the same `?search=` the list screens use, so a result here
 * and a result there are the same query with the same access rules: a
 * salesperson's palette finds their own clients and nobody else's, because
 * the engine never answered with anybody else's.
 *
 * The rows are laid out as the Heyo CMS palette lays them out, group for
 * group: **Create**, then the tables with their path under the name (the
 * CMS's Collections), then one-line rows for the rest (its Globals and
 * Library). A path under "Home" or under every Settings tab only made each
 * row twice as tall without saying anything the group heading did not.
 */
export function CommandPalette({
  open,
  onOpenChange,
  onChangePassword,
}: {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  /** Omitted when there is no password to change (an API-key actor). */
  onChangePassword?: () => void;
}) {
  const { config, theme, toggleTheme } = usePanel();
  const { navigate } = useRouter();
  const [query, setQuery] = useState("");
  const debounced = useDebounced(query, 200);
  /**
   * One object per row id, reused across renders.
   *
   * The palette's rows are rebuilt on every keystroke, and the list keeps
   * its highlight by item *identity*: handing it a fresh object for the
   * same row resets the highlight on every character, so Enter had nothing
   * to run.
   */
  const cache = useRef(new Map<string, CommandItem>());

  // Only models that have something to match on, and only while the
  // palette is open: a closed palette must not poll the API.
  const searchable = config.models.filter((model) => model.titleField && model.can.read);

  const found = useAsync<{ path: string; label: string; title: string; icon: string | null }[]>(
    async (signal) => {
      const term = debounced.trim();
      if (!open || term.length < 2) return [];
      const pages = await Promise.all(
        searchable.slice(0, 6).map(async (model) => {
          try {
            const page = await api.get<{ records: Record<string, unknown>[] }>(apiPath(model), {
              signal,
              query: { limit: 5, search: term },
            });
            return page.records.map((record) => ({
              path: `${panelPath(model)}/${String(record.id)}`,
              label: model.plural,
              title: recordTitle(model, record),
              icon: model.icon,
            }));
          } catch {
            // One model refusing — or not answering yet — is not the
            // palette failing.
            return [];
          }
        }),
      );
      return pages.flat();
    },
    [debounced, open],
  );

  const items = useMemo<CommandItem[]>(() => {
    // The tables: the role's own places (a salesperson's "My clients",
    // "To contact") and every model in the sidebar's Data tree, each with
    // its path under the name — the CMS's Collections group.
    const data: CommandItem[] = [
      ...config.navigation
        .filter((item) => !item.children?.length)
        .map((item) => ({
          value: `go:${item.path}`,
          label: item.label,
          description: item.path,
          icon: iconFor(item.icon),
          group: "Data",
          keywords: [item.key],
        })),
      ...dataModels(config).map((model) => ({
        value: `go:${panelPath(model)}`,
        label: model.plural,
        description: panelPath(model),
        icon: iconFor(model.icon),
        group: "Data",
        keywords: [model.slug, model.singular],
      })),
    ];

    // A place with children is its children, one line each, under its own
    // name: Settings → Team, Models, Webhooks… There is no separate
    // "Settings" row, because `/settings` *is* its first tab, and the group
    // heading already says it — the CMS's Globals group.
    const sections: CommandItem[] = config.navigation.flatMap((parent) =>
      (parent.children ?? []).map((item) => ({
        value: `go:${item.path}`,
        label: item.label,
        icon: iconFor(item.icon),
        group: parent.label,
        keywords: [item.key, parent.key],
      })),
    );

    // Everything else, one line each — the CMS's Library, theme toggle last.
    const general: CommandItem[] = [
      {
        value: "go:/",
        label: "Home",
        icon: IconHome,
        group: "General",
        keywords: ["dashboard", "start"],
      },
      ...(onChangePassword
        ? [
            {
              value: "password",
              label: "Change password",
              icon: IconKey,
              group: "General",
              keywords: ["account", "security"],
            },
          ]
        : []),
      {
        value: "theme",
        label: theme === "dark" ? "Switch to light mode" : "Switch to dark mode",
        icon: theme === "dark" ? IconSun : IconMoon,
        group: "General",
        keywords: ["theme", "dark", "light", "appearance"],
      },
    ];

    const creates: CommandItem[] = config.models
      .filter((model) => model.can.create)
      .map((model) => ({
        value: `go:${panelPath(model)}/new`,
        label: `New ${singular(model)}`,
        icon: IconPlus,
        group: "Create",
        keywords: ["new", "create", model.slug],
      }));

    const records: CommandItem[] = (found.data ?? []).map((entry) => ({
      value: `go:${entry.path}`,
      label: entry.title,
      description: entry.label,
      icon: iconFor(entry.icon),
      group: "Records",
    }));

    // `Command` hands filtering over as soon as `onQueryChange` is set,
    // which it has to be for the record search. The static rows are matched
    // here instead; the records arrive already matched by the engine.
    const term = query.trim().toLowerCase();
    const keep = (item: CommandItem) =>
      term === "" ||
      term
        .split(/\s+/)
        .every((part) =>
          [item.label, item.group, ...(item.keywords ?? [])].join(" ").toLowerCase().includes(part),
        );

    const stable = (item: CommandItem): CommandItem => {
      const previous = cache.current.get(item.value);
      if (previous && previous.label === item.label) return previous;
      cache.current.set(item.value, item);
      return item;
    };

    return [
      ...records,
      ...creates.filter(keep),
      ...data.filter(keep),
      ...sections.filter(keep),
      ...general.filter(keep),
    ].map(stable);
  }, [config, theme, found.data, query, onChangePassword]);

  const run = useCallback(
    (item: CommandItem) => {
      if (item.value === "theme") {
        toggleTheme();
        return;
      }
      if (item.value === "password") {
        onChangePassword?.();
        return;
      }
      navigate(item.value.slice(3));
    },
    [navigate, toggleTheme, onChangePassword],
  );

  /**
   * Enter, when the list has not highlighted anything yet.
   *
   * `Command` hands its roving highlight to Base UI, which arms it on the
   * first arrow key rather than on the first keystroke. That leaves the
   * obvious gesture — ⌘K, type three letters, Enter — doing nothing at all
   * in front of a list of five matches, and "press the down arrow first" is
   * not a thing anybody will discover. Capture phase, and only when nothing
   * is highlighted, so the moment Base UI *does* own the keystroke this
   * stays out of its way.
   */
  const latest = useRef(items);
  latest.current = items;
  useEffect(() => {
    if (!open) return;
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key !== "Enter" || event.defaultPrevented) return;
      const palette = document.querySelector('[data-slot="command"]');
      if (!palette || palette.querySelector("[data-highlighted]")) return;
      const first = latest.current[0];
      if (!first || first.disabled) return;
      event.preventDefault();
      event.stopPropagation();
      onOpenChange(false);
      setQuery("");
      run(first);
    };
    document.addEventListener("keydown", onKeyDown, true);
    return () => document.removeEventListener("keydown", onKeyDown, true);
  }, [open, onOpenChange, run]);

  return (
    <Command
      open={open}
      onOpenChange={(next) => {
        onOpenChange(next);
        if (!next) setQuery("");
      }}
      items={items}
      query={query}
      onQueryChange={setQuery}
      loading={found.loading && debounced.trim().length >= 2}
      placeholder="Search clients, or jump to a screen…"
      emptyMessage={
        query.trim().length < 2
          ? "Type at least two letters to search records."
          : "Nothing matches."
      }
      onSelect={run}
    />
  );
}
