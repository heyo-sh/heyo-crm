import type { ActivityEntry, ActivityPage, CrmUser } from "@heyo-sh/heyo-crm/types";
import {
  Badge,
  Button,
  DataTable,
  Empty,
  Popover,
  Select,
  Text,
  Tooltip,
  cn,
} from "@heyo-sh/heyo-ui";
import { IconActivity, IconFilter, IconFilterOff } from "@tabler/icons-react";
import { useState } from "react";

import { activityActor, describeActivity } from "../../lib/activity";
import { api } from "../../lib/api";
import { formatDateTime, formatRelative } from "../../lib/format";
import { useAsync } from "../../lib/hooks";
import { usePanel } from "../../lib/panel";
import { useRouter } from "../../lib/router";
import { ErrorNote } from "../../components/chrome";
import { PageLoader } from "../../components/page";

/**
 * What a line is about, as the action prefixes the engine filters by.
 * "Changes" — everything but sign-ins — is where the tab opens.
 */
const kinds = [
  { value: "changes", label: "All changes", query: { exclude: "auth." } },
  { value: "all", label: "Everything, sign-ins included", query: {} },
  { value: "team", label: "Team", query: { only: "user." } },
  { value: "auth", label: "Sign-ins", query: { only: "auth." } },
  { value: "schema", label: "Models and fields", query: { only: "model.,field.,fields." } },
  { value: "imports", label: "Imports", query: { only: "import." } },
  { value: "allocations", label: "Allocations", query: { only: "allocation." } },
  { value: "records", label: "Bulk archive and restore", query: { only: "records." } },
  { value: "keys", label: "API keys", query: { only: "apikey." } },
  { value: "webhooks", label: "Webhooks", query: { only: "webhook." } },
] as const;
type Kind = (typeof kinds)[number]["value"];

const periods = [
  { value: "any", label: "Any time", hours: null },
  { value: "day", label: "Last 24 hours", hours: 24 },
  { value: "week", label: "Last 7 days", hours: 24 * 7 },
  { value: "month", label: "Last 30 days", hours: 24 * 30 },
] as const;
type Period = (typeof periods)[number]["value"];

interface Filters {
  kind: Kind;
  /** A user id, or "" for anyone. */
  who: string;
  period: Period;
}

const defaults: Filters = { kind: "changes", who: "", period: "any" };

/**
 * Settings → Activity: the audit trail, as the CMS has it.
 *
 * Every line was written by the engine inside the write that caused it —
 * an invitation, a role change, an import, an allocation, a field added —
 * and is phrased here (`lib/activity`) with the person named.
 *
 * Two ways in. The search box matches the lines on screen as they read —
 * the sentence, the detail, the person — because the sentence is made
 * here and the engine never stores one. The filters go to the engine:
 * what a line is about (an action prefix), who did it and since when, so
 * "everything Anna did this week" is the whole trail, not the latest page.
 * Sign-ins are left out until asked for: they are most of the lines and
 * the least of the story, but "who failed to sign in at 3am" is a
 * question this is the only place to answer.
 */
export function ActivityTab() {
  const { config, session } = usePanel();
  const { navigate } = useRouter();
  const [filters, setFilters] = useState<Filters>(defaults);

  const activity = useAsync<ActivityPage>(
    (signal) => {
      const kind = kinds.find((entry) => entry.value === filters.kind)?.query ?? {};
      const hours = periods.find((entry) => entry.value === filters.period)?.hours ?? null;
      return api.get("/activity", {
        signal,
        query: {
          limit: 200,
          ...kind,
          ...(filters.who ? { actor: filters.who } : {}),
          ...(hours === null
            ? {}
            : { since: new Date(Date.now() - hours * 3_600_000).toISOString() }),
        },
      });
    },
    [filters.kind, filters.who, filters.period],
  );
  const team = useAsync<{ users: CrmUser[] }>(
    (signal) => api.get("/users", { signal, query: { limit: 200 } }),
    [],
  );

  const person = (id: unknown): string | null => {
    if (typeof id !== "string") return null;
    if (id === session.user?.id) return "you";
    const user = team.data?.users.find((entry) => entry.id === id);
    return user ? (user.name ?? user.email) : null;
  };
  const describe = (entry: ActivityEntry) => describeActivity(entry, { config, person });

  if (activity.loading && !activity.data) return <PageLoader />;

  const total = activity.data?.total ?? 0;
  const shown = activity.data?.entries.length ?? 0;
  const filtered =
    filters.kind !== defaults.kind ||
    filters.who !== defaults.who ||
    filters.period !== defaults.period;

  return (
    <div className="space-y-3">
      <ErrorNote error={activity.error} />
      <DataTable
        title="Activity"
        description={`One line per change, written inside the write that caused it.${total > shown ? ` The latest ${shown} of ${total.toLocaleString()}.` : ""}`}
        rows={activity.data?.entries ?? []}
        getRowId={(entry) => entry.id}
        columnToggle={false}
        searchable
        searchPlaceholder="Search activity…"
        searchFields={(entry) => {
          const line = describe(entry);
          return [line.title, line.detail, activityActor(entry), entry.actor?.email, entry.action];
        }}
        toolbar={
          <ActivityFilters
            value={filters}
            onChange={setFilters}
            team={team.data?.users ?? []}
            self={session.user?.id ?? null}
          />
        }
        onRowClick={(entry) => {
          const to = describe(entry).to;
          if (to) navigate(to);
        }}
        columns={[
          {
            id: "what",
            header: "What",
            primary: true,
            cell: (entry) => {
              const line = describe(entry);
              const Icon = line.icon;
              return (
                <span className="flex min-w-0 items-center gap-2.5">
                  <Icon
                    className={cn(
                      "size-4 shrink-0",
                      line.tone === "danger"
                        ? "text-heyo-danger"
                        : line.tone === "warning"
                          ? "text-heyo-warning"
                          : "text-heyo-subtle",
                    )}
                  />
                  <span className="flex min-w-0 flex-col">
                    <span className="truncate">{line.title}</span>
                    {line.detail ? (
                      <Text size="xs" tone="subtle" as="span" truncate>
                        {line.detail}
                      </Text>
                    ) : null}
                  </span>
                </span>
              );
            },
          },
          {
            id: "who",
            header: "Who",
            cell: (entry) => (
              <Text size="sm" tone="subtle" as="span">
                {activityActor(entry)}
              </Text>
            ),
          },
          {
            id: "when",
            header: "When",
            align: "end",
            cell: (entry) => (
              <Tooltip content={formatDateTime(entry.createdAt)}>
                <Text size="xs" tone="subtle" as="span" className="whitespace-nowrap">
                  {formatRelative(entry.createdAt)}
                </Text>
              </Tooltip>
            ),
          },
        ]}
        empty={
          <div className="py-6">
            {filtered ? (
              <Empty
                icon={IconFilterOff}
                title="Nothing matches these filters"
                description="No line in the trail is of that kind, by that person, in that time."
                action={
                  <Button size="sm" variant="outline" onClick={() => setFilters(defaults)}>
                    Clear filters
                  </Button>
                }
              />
            ) : (
              <Empty
                icon={IconActivity}
                title="Nothing recorded yet"
                description="Invitations, imports, allocations and changes to the data model appear here as they happen."
              />
            )}
          </div>
        }
      />
    </div>
  );
}

/**
 * The filters, in a popover the way a model's table has its own: one
 * button in the toolbar with a count on it, three choices inside. A
 * choice applies at once — there is nothing half-typed to wait for.
 */
function ActivityFilters({
  value,
  onChange,
  team,
  self,
}: {
  value: Filters;
  onChange: (next: Filters) => void;
  team: CrmUser[];
  self: string | null;
}) {
  const active =
    (value.kind !== defaults.kind ? 1 : 0) +
    (value.who !== defaults.who ? 1 : 0) +
    (value.period !== defaults.period ? 1 : 0);

  const kindItems = kinds.map(({ value: key, label }) => ({ value: key, label }));
  const periodItems = periods.map(({ value: key, label }) => ({ value: key, label }));
  // Invited accounts have done nothing yet; everyone else, you first.
  const whoItems = [
    { value: "", label: "Anyone" },
    ...team
      .filter((user) => user.status !== "invited")
      .sort((a, b) => (a.id === self ? -1 : b.id === self ? 1 : 0))
      .map((user) => ({
        value: user.id,
        label: user.id === self ? `${user.name ?? user.email} (you)` : (user.name ?? user.email),
      })),
  ];

  return (
    <Popover>
      <Popover.Trigger
        render={
          <Button
            size="sm"
            variant={active > 0 ? "secondary" : "ghost"}
            icon={IconFilter}
            aria-label="Filters"
          >
            Filter
            {active > 0 ? (
              <Badge variant="contrast" size="sm" className="ml-1">
                {active}
              </Badge>
            ) : null}
          </Button>
        }
      />
      <Popover.Content
        align="end"
        className="w-[min(20rem,calc(100vw-2rem))]"
        title="Filters"
        description="Applied to the whole trail, not just the lines on screen."
      >
        <div className="space-y-3">
          <Select
            label="Type"
            value={value.kind}
            items={kindItems}
            onValueChange={(next) => onChange({ ...value, kind: String(next) as Kind })}
          >
            <Select.Trigger size="sm" aria-label="Type" />
            <Select.Content items={kindItems} />
          </Select>
          <Select
            label="Who"
            value={value.who}
            items={whoItems}
            onValueChange={(next) => onChange({ ...value, who: String(next ?? "") })}
          >
            <Select.Trigger size="sm" aria-label="Who" />
            <Select.Content items={whoItems} />
          </Select>
          <Select
            label="When"
            value={value.period}
            items={periodItems}
            onValueChange={(next) => onChange({ ...value, period: String(next) as Period })}
          >
            <Select.Trigger size="sm" aria-label="When" />
            <Select.Content items={periodItems} />
          </Select>
          <div className="flex justify-end pt-1">
            <Button
              size="sm"
              variant="ghost"
              icon={IconFilterOff}
              disabled={active === 0}
              onClick={() => onChange(defaults)}
            >
              Clear filters
            </Button>
          </div>
        </div>
      </Popover.Content>
    </Popover>
  );
}
