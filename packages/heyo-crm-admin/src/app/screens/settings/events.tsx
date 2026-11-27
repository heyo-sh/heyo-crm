import type { EventIngestResult, StoredEvent } from "@heyo-sh/heyo-crm/types";
import {
  Badge,
  Button,
  DataTable,
  Dialog,
  Empty,
  Input,
  Text,
  Tooltip,
  cn,
} from "@heyo-sh/heyo-ui";
import { IconBolt, IconCircleCheck, IconLink, IconUserPlus, IconX } from "@tabler/icons-react";
import { useEffect, useState } from "react";

import { api } from "../../lib/api";
import { formatDateTime, formatRelative, recordTitle } from "../../lib/format";
import { useAsync } from "../../lib/hooks";
import { clientsModel } from "../../lib/models";
import { usePanel } from "../../lib/panel";
import { useRouter } from "../../lib/router";
import { toast } from "../../lib/toast";
import { ErrorNote } from "../../components/chrome";
import { useConfirm } from "../../components/confirm";
import { PageLoader } from "../../components/page";

type Status = "unmatched" | "processed" | "dismissed";

/** What `?status=` narrows the log to, in words for the toolbar. */
const statuses: Record<Status, string> = {
  unmatched: "Waiting for a decision",
  processed: "Applied",
  dismissed: "Dismissed",
};

/**
 * Settings → Events: what the SaaS sent, and what waits for you.
 *
 * One table: every event, newest first. With clients created from events
 * (the default), an event only waits when its external id and its email
 * name two different clients, or when its only match is archived — Home
 * says so when it happens and links here with `?status=unmatched`; the
 * toolbar then names the narrowing and offers the way out.
 *
 * Three verbs on a waiting event. **Attach** names the client the event is
 * about and processes it as if it had matched. **Create client** makes one
 * in the pool from the event's email and id. **Dismiss** keeps the row,
 * marked, so the same event id from the SaaS is still a replay and not a
 * second decision.
 */
export function EventsTab() {
  const confirm = useConfirm();
  const { config } = usePanel();
  const { query, navigate } = useRouter();
  const requested = query.get("status");
  const status =
    requested !== null && Object.hasOwn(statuses, requested) ? (requested as Status) : null;
  const [attaching, setAttaching] = useState<StoredEvent | null>(null);

  const events = useAsync<{ events: StoredEvent[]; total: number }>(
    (signal) =>
      api.get("/events", { signal, query: { limit: 100, ...(status ? { status } : {}) } }),
    [status],
  );

  const act = async (action: () => Promise<unknown>, message: string): Promise<void> => {
    try {
      await action();
      await events.reload();
      toast.success(message);
    } catch (error) {
      toast.error(error);
    }
  };

  const description = config.integration.createClientsFromEvents
    ? "Everything your SaaS reported, newest first. An event about somebody new creates the client in the pool; one whose id and email name two different clients, or whose only match is archived, waits for you. Nothing is merged on its own."
    : "Everything your SaaS reported, newest first. Creating clients from events is switched off, so an event about somebody the CRM does not know waits for you, as does one whose id and email name two different clients.";

  if (events.loading && !events.data) return <PageLoader />;

  return (
    <div className="space-y-3">
      <ErrorNote error={events.error} />
      <DataTable
        title="Events"
        description={description}
        rows={events.data?.events ?? []}
        getRowId={(event) => event.id}
        columnToggle={false}
        toolbar={
          status ? (
            <>
              <Badge size="sm" variant="outline">
                {statuses[status]}
              </Badge>
              <Button
                size="sm"
                variant="ghost"
                icon={IconX}
                onClick={() => navigate("/settings/events", { replace: true })}
              >
                Show every event
              </Button>
            </>
          ) : undefined
        }
        onRowClick={(event) => {
          if (event.recordId) navigate(`/clients/${event.recordId}`);
        }}
        columns={[
          {
            id: "type",
            header: "Event",
            primary: true,
            cell: (event) => (
              <span className="flex items-center gap-2">
                <span className="font-mono text-xs">{event.type}</span>
                {event.lifecycle ? (
                  <Badge size="sm" variant="outline">
                    → {event.lifecycle}
                  </Badge>
                ) : null}
              </span>
            ),
          },
          {
            id: "client",
            header: "Client",
            cell: (event) => (
              <span className="flex flex-col">
                <Text size="sm" as="span">
                  {event.client.email ?? "—"}
                </Text>
                {event.client.externalId ? (
                  <Text size="xs" tone="subtle" as="span" mono>
                    {event.client.externalId}
                  </Text>
                ) : null}
              </span>
            ),
          },
          {
            id: "status",
            header: "Status",
            cell: (event) => <StatusBadge event={event} />,
          },
          {
            id: "received",
            header: "Happened",
            align: "end",
            cell: (event) => (
              <Tooltip
                content={`Happened ${formatDateTime(event.occurredAt)}, received ${formatDateTime(event.createdAt)}`}
              >
                <Text size="xs" tone="subtle" as="span" className="whitespace-nowrap">
                  {formatRelative(event.occurredAt)}
                </Text>
              </Tooltip>
            ),
          },
          {
            id: "actions",
            header: "Actions",
            actions: true,
            cell: (event) =>
              event.status !== "unmatched" ? null : (
                <>
                  <Button
                    size="sm"
                    variant="outline"
                    icon={IconLink}
                    onClick={() => setAttaching(event)}
                  >
                    Attach
                  </Button>
                  <Button
                    size="sm"
                    variant="outline"
                    icon={IconUserPlus}
                    onClick={() =>
                      void confirm({
                        title: "Create a client from this event?",
                        description:
                          "A new client in the pool with the email and the external id the event names, at the lifecycle the event implies. The event is applied to it.",
                        consequences: [
                          event.client.email,
                          event.client.externalId,
                          event.lifecycle ? `lifecycle: ${event.lifecycle}` : null,
                        ].filter((line): line is string => line !== null),
                        confirmLabel: "Create client",
                        run: async () => {
                          const result = await api.post<EventIngestResult>(
                            `/events/${event.id}/create-client`,
                          );
                          await events.reload();
                          toast.success("Client created.");
                          if (result.client) navigate(`/clients/${result.client.id}`);
                        },
                      })
                    }
                  >
                    Create client
                  </Button>
                  <Button
                    size="sm"
                    variant="ghost"
                    shape="square"
                    icon={IconX}
                    aria-label="Dismiss event"
                    onClick={() =>
                      void confirm({
                        title: "Dismiss this event?",
                        description:
                          "Kept and marked dismissed: the SaaS sending the same event id again gets the same answer, and no client changes.",
                        consequences: [
                          `${event.type} · ${event.client.email ?? event.client.externalId ?? ""}`,
                        ],
                        confirmLabel: "Dismiss",
                        destructive: true,
                        run: () => act(() => api.post(`/events/${event.id}/dismiss`), "Dismissed."),
                      })
                    }
                  />
                </>
              ),
          },
        ]}
        empty={
          <div className="py-6">
            {status === "unmatched" ? (
              <Empty
                icon={IconCircleCheck}
                title="Nothing waits for a decision"
                description="An event lands here only when the CRM cannot tell which client it is about without guessing."
              />
            ) : (
              <Empty
                icon={IconBolt}
                title="No events yet"
                description="Your SaaS reports sign-ups, activations, payments and churn to POST /v1/events with an API key. Each one shows up here and on the client's timeline."
                hint="The </> button above has a snippet to start from."
              />
            )}
          </div>
        }
      />

      <AttachDialog
        event={attaching}
        onOpenChange={(open) => !open && setAttaching(null)}
        onDone={async (result) => {
          setAttaching(null);
          await events.reload();
          toast.success("Attached and processed.");
          if (result.client) navigate(`/clients/${result.client.id}`);
        }}
      />
    </div>
  );
}

const reasons: Record<string, string> = {
  no_match: "no client matches",
  conflict: "id and email disagree",
  archived: "the match is archived",
};

function StatusBadge({ event }: { event: StoredEvent }) {
  if (event.status === "processed") {
    return (
      <Badge size="sm" variant="success" dot>
        applied
      </Badge>
    );
  }
  if (event.status === "dismissed") {
    return (
      <Badge size="sm" variant="neutral" dot>
        dismissed
      </Badge>
    );
  }
  return (
    <Badge size="sm" dot variant={event.reason === "conflict" ? "danger" : "warning"}>
      {reasons[event.reason ?? ""] ?? "waiting"}
    </Badge>
  );
}

interface Candidate {
  id: string;
  title: string;
  email: string | null;
  externalId: string | null;
  owner: string | null;
}

/**
 * The attach dialog: find the client, confirm, done.
 *
 * The search goes to `GET /clients?search=` — the same search the table
 * uses — rather than loading the book into a combobox: the administrator
 * is looking for one person by name, email or id. The engine's refusal
 * (the client carries a different external id, or is archived) stays
 * inside the dialog where the choice was made.
 */
function AttachDialog({
  event,
  onOpenChange,
  onDone,
}: {
  event: StoredEvent | null;
  onOpenChange: (open: boolean) => void;
  onDone: (result: EventIngestResult) => void | Promise<void>;
}) {
  const { config } = usePanel();
  const clients = clientsModel(config);
  const [search, setSearch] = useState("");
  const [chosen, setChosen] = useState<Candidate | null>(null);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<unknown>(null);
  const open = event !== null;

  // Start from what the event itself says: the address or the id.
  useEffect(() => {
    if (!event) return;
    setSearch(event.client.email ?? event.client.externalId ?? "");
    setChosen(null);
    setError(null);
  }, [event?.id]);

  const results = useAsync<Candidate[]>(
    async (signal) => {
      if (!open || !clients || search.trim().length === 0) return [];
      const page = await api.get<{ records: Record<string, unknown>[] }>("/clients", {
        signal,
        query: { search: search.trim(), limit: 10 },
      });
      return page.records.map((record) => ({
        id: String(record.id),
        title: recordTitle(clients, record),
        email: typeof record.email === "string" ? record.email : null,
        externalId: typeof record.external_id === "string" ? record.external_id : null,
        owner:
          typeof record.owner === "object" && record.owner !== null
            ? ((record.owner as { name?: string | null; email?: string }).name ??
              (record.owner as { email?: string }).email ??
              null)
            : null,
      }));
    },
    [open, search, clients?.slug],
  );

  const attach = async () => {
    if (!event || !chosen) return;
    setBusy(true);
    setError(null);
    try {
      const result = await api.post<EventIngestResult>(`/events/${event.id}/attach`, {
        body: { clientId: chosen.id },
      });
      await onDone(result);
    } catch (cause) {
      setError(cause);
    } finally {
      setBusy(false);
    }
  };

  const named = event
    ? [event.client.email, event.client.externalId].filter(Boolean).join(" · ")
    : "";

  return (
    <Dialog open={open} onOpenChange={onOpenChange}>
      <Dialog.Content>
        <Dialog.Header>
          <Dialog.Title>Attach to a client</Dialog.Title>
          <Dialog.Description>
            {event ? `${event.type}${named ? ` · ${named}` : ""} — ` : ""}
            applied to the client you choose, as if it had matched.
          </Dialog.Description>
        </Dialog.Header>
        <Dialog.Body className="space-y-3">
          <Input
            label="Find the client"
            autoFocus
            value={search}
            placeholder="Name, email or external id"
            onChange={(change) => {
              setSearch(change.target.value);
              setChosen(null);
            }}
          />
          <div className="flex flex-col gap-1 rounded-lg bg-heyo-control p-1 ring-1 ring-heyo-line">
            {results.loading && !results.data ? (
              <Text size="sm" tone="subtle" className="px-2 py-1">
                Searching…
              </Text>
            ) : (results.data ?? []).length === 0 ? (
              <Text size="sm" tone="subtle" className="px-2 py-1">
                {search.trim().length === 0 ? "Type to search." : "No client matches."}
              </Text>
            ) : (
              (results.data ?? []).map((candidate) => (
                <button
                  key={candidate.id}
                  type="button"
                  aria-pressed={chosen?.id === candidate.id}
                  onClick={() => setChosen(candidate)}
                  className={cn(
                    "flex cursor-pointer items-center justify-between gap-3 rounded-md border-0 bg-transparent px-2 py-1.5 text-left hover:bg-heyo-tint",
                    chosen?.id === candidate.id && "bg-heyo-tint ring-1 ring-heyo-line",
                  )}
                >
                  <span className="flex min-w-0 flex-col">
                    <Text size="sm" as="span" truncate>
                      {candidate.title}
                    </Text>
                    <Text size="xs" tone="subtle" as="span" truncate>
                      {[candidate.email, candidate.externalId].filter(Boolean).join(" · ") || "—"}
                    </Text>
                  </span>
                  <Text size="xs" tone="subtle" as="span" className="whitespace-nowrap">
                    {candidate.owner ?? "pool"}
                  </Text>
                </button>
              ))
            )}
          </div>
          <ErrorNote error={error} />
        </Dialog.Body>
        <Dialog.Footer>
          <Button variant="ghost" onClick={() => onOpenChange(false)}>
            Cancel
          </Button>
          <Button disabled={!chosen || busy} loading={busy} onClick={() => void attach()}>
            Attach
          </Button>
        </Dialog.Footer>
      </Dialog.Content>
    </Dialog>
  );
}
