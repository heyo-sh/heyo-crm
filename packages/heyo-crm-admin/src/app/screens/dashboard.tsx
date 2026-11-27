import type {
  ActivityPage,
  CrmUser,
  PanelModel,
  SalesOverview,
  SalesRow,
} from "@heyo-sh/heyo-crm/types";
import {
  Badge,
  Button,
  Card,
  DataTable,
  Empty,
  Spinner,
  Stat,
  Text,
  Tooltip,
} from "@heyo-sh/heyo-ui";
import {
  IconActivity,
  IconAlertTriangle,
  IconArrowRight,
  IconBriefcase,
  IconCalendarDue,
  IconChevronRight,
  IconInbox,
  IconMessageCircle,
  IconPhone,
  IconUserCheck,
  IconUserPlus,
  IconUsers,
  type Icon,
} from "@tabler/icons-react";
import { useState, type ReactNode } from "react";

import { api } from "../lib/api";
import { cellText, formatDate, formatDateTime, formatRelative, recordTitle } from "../lib/format";
import { useAsync } from "../lib/hooks";
import { clientsModel } from "../lib/models";
import { usePanel } from "../lib/panel";
import { Link, useRouter } from "../lib/router";
import { toast } from "../lib/toast";
import { ActivityFeed } from "../components/activity-feed";
import { AllocateDialog, describeBatch } from "../components/allocate";
import { ErrorNote } from "../components/chrome";
import { Page, PageBar, PageBody } from "../components/page";

/**
 * Home: the CMS's dashboard, for a CRM.
 *
 * The same frame — a greeting strip, a row of numbers, then the thing you came
 * for — with the CRM's two answers in it. An administrator came to see how the
 * team is doing: the pool, who holds how many, who registered, whose calls are
 * overdue, and what happened lately. A salesperson came to see what to do
 * today: their book in four numbers, who to call, who just registered.
 *
 * No charts. Every number is counted by the engine with
 * the caller's own access rule, so a salesperson's numbers are theirs.
 */
export function Dashboard() {
  const { config, session, can } = usePanel();
  const [allocating, setAllocating] = useState(false);
  const [version, setVersion] = useState(0);
  const isAdmin = session.actor?.role === "admin";
  const clients = clientsModel(config);
  const canAllocate = isAdmin && !!clients && can("allocations:create");

  const who = session.user?.name?.trim();
  const greeting = who ? `Hello, ${who}` : "Hello";

  return (
    <Page>
      <PageBar
        crumbs={[{ label: "Home" }]}
        actions={
          canAllocate ? (
            <Button
              size="sm"
              variant="primary"
              icon={IconUserPlus}
              onClick={() => setAllocating(true)}
            >
              Allocate
            </Button>
          ) : null
        }
      />

      <PageBody flush className="overflow-auto heyo-scrollbar">
        <DashboardGreeting greeting={greeting} />

        <div className="mx-auto w-full max-w-6xl space-y-5 p-4 md:p-6">
          {isAdmin ? <AdminHome key={version} /> : clients ? <SalesHome model={clients} /> : null}
        </div>
      </PageBody>

      {canAllocate && clients ? (
        <AllocateDialog
          open={allocating}
          onOpenChange={setAllocating}
          model={clients}
          scope={{}}
          describeScope="the whole pool"
          onDone={(result) => {
            toast.success(describeBatch(result.batch));
            setVersion((current) => current + 1);
          }}
        />
      ) : null}
    </Page>
  );
}

// ---------------------------------------------------------------------------
// The administrator's Home
// ---------------------------------------------------------------------------

function AdminHome() {
  const { config, can } = usePanel();
  const { navigate } = useRouter();
  const clients = clientsModel(config);

  const sales = useAsync<SalesOverview>((signal) => api.get("/sales", { signal }), []);
  const registered = useAsync<{ total: number | null } | null>(
    async (signal) =>
      clients
        ? api.get("/clients", { signal, query: { view: "registered", count: true, limit: 1 } })
        : null,
    [clients?.id],
  );
  // Optimistic, like the CMS's feed: an account without the permission
  // sees a Home without the line, not an error.
  const waiting = useAsync<{ total: number } | null>(
    async (signal) =>
      can("events:manage")
        ? api
            .get<{ total: number }>("/events", { signal, query: { status: "unmatched", limit: 1 } })
            .catch(() => null)
        : null,
    [],
  );
  const activity = useAsync<ActivityPage | null>(
    async (signal) =>
      can("activity:read")
        ? api
            .get<ActivityPage>("/activity", { signal, query: { limit: 8, exclude: "auth." } })
            .catch(() => null)
        : null,
    [],
  );
  const team = useAsync<{ users: CrmUser[] }>(
    async (signal) =>
      can("users:read") ? api.get("/users", { signal, query: { limit: 200 } }) : { users: [] },
    [],
  );

  const rows = sales.data?.team ?? [];
  const totals = rows.reduce(
    (sum, row) => ({ allocated: sum.allocated + row.allocated, due: sum.due + row.due }),
    { allocated: 0, due: 0 },
  );
  const pending = waiting.data?.total ?? 0;

  return (
    <>
      <ErrorNote error={sales.error} />

      {pending > 0 ? (
        <Attention
          to="/settings/events?status=unmatched"
          title={`${pending} event${pending === 1 ? "" : "s"} from your SaaS ${pending === 1 ? "waits" : "wait"} for a decision`}
          description="The CRM could not tell which client they are about without guessing. Attach each one to a client, create the client, or dismiss it."
        />
      ) : null}

      <Stat.Group columns={4}>
        <Stat icon={IconInbox} label="In the pool" value={number(sales.data?.pool)} />
        <Stat
          icon={IconBriefcase}
          label="Allocated"
          value={sales.data ? totals.allocated.toLocaleString() : "—"}
        />
        <Stat
          icon={IconUserCheck}
          label="Registered this week"
          value={number(registered.data?.total)}
        />
        <Stat
          icon={IconCalendarDue}
          label="Due for contact"
          value={sales.data ? totals.due.toLocaleString() : "—"}
        />
      </Stat.Group>

      <DataTable
        title="Sales team"
        description="Counted by the database over active clients. Open a person to see their book."
        rows={rows}
        loading={sales.loading && !sales.data}
        loadingRows={2}
        getRowId={(row) => row.user.id}
        columnToggle={false}
        onRowClick={(row) => navigate(`/clients?owner=${encodeURIComponent(row.user.id)}`)}
        columns={teamColumns}
        empty={
          <div className="py-6">
            <Empty
              icon={IconUsers}
              title="Nobody on the team yet"
              description="Invite salespeople and allocate them clients from the pool; their numbers appear here."
              action={
                <Button
                  size="sm"
                  variant="primary"
                  icon={IconUserPlus}
                  nativeButton={false}
                  render={<Link to="/settings/team" />}
                >
                  Invite
                </Button>
              }
            />
          </div>
        }
      />

      {can("activity:read") ? (
        <FeedCard
          icon={IconActivity}
          title="Recent activity"
          to="/settings/activity"
          loading={activity.loading && !activity.data}
          empty={(activity.data?.entries.length ?? 0) === 0}
          emptyText="Imports, allocations, invitations and schema changes appear here as they happen."
        >
          <ActivityFeed entries={activity.data?.entries ?? []} team={team.data?.users ?? []} />
        </FeedCard>
      ) : null}
    </>
  );
}

const teamColumns = [
  {
    id: "who",
    header: "Salesperson",
    primary: true,
    cell: (row: SalesRow) => (
      <span className="flex items-center gap-2">
        <span>{row.user.name ?? row.user.email}</span>
        {row.user.status === "disabled" ? (
          <Badge size="sm" variant="neutral">
            deactivated
          </Badge>
        ) : null}
        {row.user.role === "admin" ? (
          <Badge size="sm" variant="outline">
            admin
          </Badge>
        ) : null}
      </span>
    ),
  },
  {
    id: "allocated",
    header: "Clients",
    numeric: true,
    cell: (row: SalesRow) => count(row.allocated),
  },
  {
    id: "inContact",
    header: "In contact",
    numeric: true,
    cell: (row: SalesRow) => count(row.inContact),
  },
  {
    id: "registered",
    header: "Registered",
    numeric: true,
    cell: (row: SalesRow) => count(row.registered),
  },
  { id: "paying", header: "Paying", numeric: true, cell: (row: SalesRow) => count(row.paying) },
  { id: "due", header: "Due", numeric: true, cell: (row: SalesRow) => count(row.due, true) },
  {
    id: "activity",
    header: "Last activity",
    align: "end" as const,
    cell: (row: SalesRow) => (
      <Tooltip content={formatDateTime(row.lastActivityAt)}>
        <Text size="sm" tone="subtle" as="span" className="whitespace-nowrap">
          {formatRelative(row.lastActivityAt)}
        </Text>
      </Tooltip>
    ),
  },
];

// ---------------------------------------------------------------------------
// The salesperson's Home
// ---------------------------------------------------------------------------

function SalesHome({ model }: { model: PanelModel }) {
  const { session } = usePanel();
  const sales = useAsync<SalesOverview>((signal) => api.get("/sales", { signal }), []);
  const mine = sales.data?.team.find((row) => row.user.id === session.user?.id);

  return (
    <>
      <ErrorNote error={sales.error} />
      <Stat.Group columns={4}>
        <Stat
          icon={IconBriefcase}
          label="My clients"
          value={number(mine?.allocated ?? (sales.data ? 0 : undefined))}
        />
        <Stat
          icon={IconMessageCircle}
          label="In contact"
          value={number(mine?.inContact ?? (sales.data ? 0 : undefined))}
        />
        <Stat
          icon={IconUserCheck}
          label="Registered"
          value={number(mine?.registered ?? (sales.data ? 0 : undefined))}
        />
        <Stat
          icon={IconPhone}
          label="To contact today"
          value={number(mine?.due ?? (sales.data ? 0 : undefined))}
        />
      </Stat.Group>

      <div className="grid gap-5 lg:grid-cols-2">
        <ViewCard
          model={model}
          view="to-contact"
          icon={IconPhone}
          title="To contact"
          emptyText="Nobody is due today. A client's next contact date puts them here."
          meta={(record) => {
            const due = typeof record.next_contact_at === "string" ? record.next_contact_at : null;
            return due ? formatDate(due) : null;
          }}
        />
        <ViewCard
          model={model}
          view="registered"
          icon={IconUserCheck}
          title="New registrations"
          emptyText="Nobody in your book registered in the SaaS in the last seven days."
          meta={(record) => {
            const lifecycle = model.fields.find((field) => field.name === "lifecycle");
            return lifecycle ? cellText(lifecycle, record.lifecycle) : null;
          }}
        />
      </div>
    </>
  );
}

/** The first rows of a saved view, each opening the client. */
function ViewCard({
  model,
  view,
  icon,
  title,
  emptyText,
  meta,
}: {
  model: PanelModel;
  view: string;
  icon: Icon;
  title: string;
  emptyText: string;
  meta: (record: Record<string, unknown>) => string | null;
}) {
  const page = useAsync<{ records: Record<string, unknown>[]; total: number | null }>(
    (signal) => api.get("/clients", { signal, query: { view, limit: 6, count: true } }),
    [view],
  );
  const records = page.data?.records ?? [];
  const total = page.data?.total ?? null;

  return (
    <FeedCard
      icon={icon}
      title={title}
      to={`/clients/${view}`}
      {...(total !== null && total > 0 ? { count: total } : {})}
      loading={page.loading && !page.data}
      empty={records.length === 0}
      emptyText={emptyText}
    >
      <ul className="m-0 flex list-none flex-col p-0">
        {records.map((record) => (
          <li key={String(record.id)} className="not-last:border-b not-last:border-heyo-hairline">
            <Link
              to={`/clients/${String(record.id)}`}
              className="group/line flex items-center gap-3 px-3 py-2.5 text-inherit no-underline transition-colors duration-100 ease-heyo hover:bg-heyo-tint heyo-focus"
            >
              <div className="min-w-0 flex-1">
                <Text size="sm" as="span" truncate className="block">
                  {recordTitle(model, record)}
                </Text>
                {typeof record.company === "string" && record.company ? (
                  <Text size="xs" tone="subtle" truncate className="block">
                    {record.company}
                  </Text>
                ) : null}
              </div>
              <Text size="xs" tone="subtle" as="span" className="shrink-0 whitespace-nowrap">
                {meta(record)}
              </Text>
              <IconChevronRight className="size-3.5 shrink-0 text-heyo-inactive transition-colors group-hover/line:text-heyo-subtle" />
            </Link>
          </li>
        ))}
      </ul>
    </FeedCard>
  );
}

// ---------------------------------------------------------------------------
// Pieces
// ---------------------------------------------------------------------------

/** A card with a titled strip and "View all", as the CMS's activity card. */
function FeedCard({
  icon: Icon,
  title,
  to,
  count: total,
  loading,
  empty,
  emptyText,
  children,
}: {
  icon: Icon;
  title: string;
  to: string;
  count?: number;
  loading: boolean;
  empty: boolean;
  emptyText: string;
  children: ReactNode;
}) {
  return (
    <section className="min-w-0">
      <Card className="gap-0 overflow-hidden p-0">
        <div className="flex h-11 items-center gap-2 border-b border-heyo-hairline px-3">
          <Icon className="size-4 text-heyo-subtle" />
          <Text size="sm" weight="medium" tone="strong" as="h2">
            {title}
          </Text>
          {total !== undefined ? (
            <Badge size="sm" variant="outline">
              {total.toLocaleString()}
            </Badge>
          ) : null}
          <Link
            to={to}
            className="ml-auto text-xs text-heyo-subtle underline-offset-2 hover:text-heyo-default hover:underline heyo-focus"
          >
            View all
          </Link>
        </div>
        {loading ? (
          <div className="flex justify-center p-6">
            <Spinner size="sm" />
          </div>
        ) : empty ? (
          <Text size="sm" tone="subtle" className="px-3 py-6 text-center">
            {emptyText}
          </Text>
        ) : (
          children
        )}
      </Card>
    </section>
  );
}

/** The one thing on Home that asks for something: shown only when it does. */
function Attention({ to, title, description }: { to: string; title: string; description: string }) {
  return (
    <Link
      to={to}
      className="group/attention flex items-center gap-3 rounded-xl bg-heyo-warning-tint px-4 py-3 text-inherit no-underline ring-1 ring-heyo-hairline transition-colors duration-100 ease-heyo heyo-focus"
    >
      <IconAlertTriangle className="size-4 shrink-0 text-heyo-warning" />
      <div className="min-w-0 flex-1">
        <Text size="sm" weight="medium" tone="strong" as="span" className="block">
          {title}
        </Text>
        <Text size="xs" tone="subtle" className="block">
          {description}
        </Text>
      </div>
      <span className="flex shrink-0 items-center gap-1 text-xs text-heyo-subtle group-hover/attention:text-heyo-default">
        Review
        <IconArrowRight className="size-3.5" />
      </span>
    </Link>
  );
}

/**
 * The greeting strip, carried over from the CMS dashboard.
 *
 * The artwork is absolutely positioned spans and a stylesheet
 * (`.heyo-banner*` in `styles.css`, where the motion is explained), so the
 * home screen paints in full on the first frame. The layers are inert and
 * `aria-hidden`: a screen reader gets the greeting, which is the only
 * content in here. The heading's padding matches the content below it, so
 * the name and the first card share one left edge.
 */
function DashboardGreeting({ greeting }: { greeting: string }) {
  return (
    <section className="heyo-banner h-26 shrink-0 overflow-hidden border-b border-heyo-hairline">
      <div aria-hidden="true" className="heyo-banner-art">
        <span className="heyo-banner-grid" />
        <span className="heyo-banner-wash heyo-banner-wash-a" />
        <span className="heyo-banner-wash heyo-banner-wash-b" />
        <span className="heyo-banner-wash heyo-banner-wash-c" />
        <span className="heyo-banner-beam heyo-banner-beam-a" />
        <span className="heyo-banner-beam heyo-banner-beam-b" />
        <span className="heyo-banner-beam heyo-banner-beam-c" />
        <span className="heyo-banner-sweep" />
        <span className="heyo-banner-veil" />
      </div>
      <div className="relative mx-auto flex h-full w-full max-w-6xl items-center px-4 md:px-6">
        {/* Regular weight, as in the CMS: the size already says this is
            the top of the page. `min-w-0` so a long name truncates. */}
        <h1 className="min-w-0 truncate text-2xl font-normal tracking-tight text-heyo-strong sm:text-3xl">
          {greeting}
        </h1>
      </div>
    </section>
  );
}

function number(value: number | null | undefined): string {
  return value === null || value === undefined ? "—" : value.toLocaleString();
}

function count(value: number, due = false) {
  return (
    <Text
      size="sm"
      tone={value === 0 ? "inactive" : due ? undefined : "subtle"}
      as="span"
      className={due && value > 0 ? "text-heyo-warning" : undefined}
    >
      {value.toLocaleString()}
    </Text>
  );
}
