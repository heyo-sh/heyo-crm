import type { WebhookDelivery, WebhookSubscription } from "@heyo-sh/heyo-crm/types";
import { Badge, Button, Checkbox, DataTable, Dialog, Input, Text } from "@heyo-sh/heyo-ui";
import { IconPlus, IconTrash, IconWebhook } from "@tabler/icons-react";
import { useState } from "react";

import { api } from "../../lib/api";
import { formatRelative } from "../../lib/format";
import { useAsync } from "../../lib/hooks";
import { usePanel } from "../../lib/panel";
import { toast } from "../../lib/toast";
import { ChoiceGroup, ErrorNote } from "../../components/chrome";
import { useConfirm } from "../../components/confirm";
import { PageLoader } from "../../components/page";
import { type CreatingProps, SettingsEmpty } from "./shared";

// ---------------------------------------------------------------------------
// Webhooks
// ---------------------------------------------------------------------------

/**
 * Webhooks: subscriptions, what happened to each delivery, and replay.
 *
 * The delivery list is the screen that matters. "It did not arrive" is the
 * only webhook support question there is, and answering it needs the
 * status, the response the receiver gave and a button that sends the same
 * event again — which is what the columns and the replay button are.
 */
export function Webhooks({ creating, onCreating }: CreatingProps) {
  const { config } = usePanel();
  const confirm = useConfirm();
  const [url, setUrl] = useState("");
  const [secret, setSecret] = useState("");
  const [events, setEvents] = useState<string[]>([...config.webhooks.events]);
  const [selected, setSelected] = useState<string | null>(null);

  const webhooks = useAsync(
    (signal) => api.get<{ webhooks: WebhookSubscription[] }>("/webhooks", { signal }),
    [],
  );
  const deliveries = useAsync(
    (signal) =>
      api.get<{ entries: WebhookDelivery[] }>(
        selected ? `/webhooks/${selected}/deliveries` : "/webhooks/deliveries",
        { signal, query: { limit: 25 } },
      ),
    [selected],
  );

  const create = async () => {
    try {
      await api.post("/webhooks", { body: { url: url.trim(), secret, events } });
      onCreating(false);
      setUrl("");
      setSecret("");
      await webhooks.reload();
      toast.success("Subscribed.");
    } catch (error) {
      toast.error(error);
    }
  };

  const act = async (action: () => Promise<unknown>, message: string): Promise<void> => {
    try {
      await action();
      await Promise.all([webhooks.reload(), deliveries.reload()]);
      toast.success(message);
    } catch (error) {
      toast.error(error);
    }
  };

  // The test's answer is the receiver's: a 200 is good news, anything
  // else is the sentence the log will show, said at once.
  const sendTest = async (webhookId: string): Promise<void> => {
    try {
      const delivery = await api.post<WebhookDelivery>(`/webhooks/${webhookId}/test`);
      await deliveries.reload();
      if (delivery.status === "delivered")
        toast.success(`Test delivered: the receiver answered ${delivery.responseStatus}.`);
      else
        toast.warning(
          `Test not delivered: ${delivery.error ?? "no answer"}. It will be retried; see the log.`,
        );
    } catch (error) {
      toast.error(error);
    }
  };

  const toggleEvent = (event: string, on: boolean) =>
    setEvents((current) =>
      on ? [...new Set([...current, event])] : current.filter((entry) => entry !== event),
    );

  // One spinner for the tab, not one per request: the subscriptions and
  // their deliveries are two halves of the same screen.
  if ((webhooks.loading && !webhooks.data) || (deliveries.loading && !deliveries.data)) {
    return <PageLoader />;
  }

  return (
    <div className="space-y-4">
      <ErrorNote error={webhooks.error} />
      {config.webhooks.enabled ? null : (
        <ErrorNote error="ENCRYPTION_KEY is not set, so a receiver's secret cannot be stored and deliveries cannot be signed. Add it to .dev.vars locally or run `wrangler secret put ENCRYPTION_KEY` in production, then reload." />
      )}

      <DataTable
        title="Subscriptions"
        description="Deliveries are signed with HMAC-SHA256 (x-heyo-signature). Five attempts with backoff, then one is parked as failed and stays replayable. Click a receiver to filter the log."
        rows={webhooks.data?.webhooks ?? []}
        getRowId={(webhook) => webhook.id}
        columnToggle={false}
        onRowClick={(webhook) => setSelected(selected === webhook.id ? null : webhook.id)}
        columns={[
          {
            id: "receiver",
            header: "Receiver",
            primary: true,
            cell: (webhook) => (
              <span className="flex items-center gap-1.5">
                <Text size="sm" as="span" mono truncate>
                  {webhook.url}
                </Text>
                {webhook.active ? null : (
                  <Badge size="sm" variant="neutral">
                    paused
                  </Badge>
                )}
                {selected === webhook.id ? (
                  <Badge size="sm" variant="contrast">
                    filtering
                  </Badge>
                ) : null}
              </span>
            ),
          },
          {
            id: "events",
            header: "Events",
            cell: (webhook) => (
              <Text size="xs" tone="subtle" as="span">
                {webhook.events.join(", ")}
              </Text>
            ),
          },
          {
            id: "actions",
            header: "Actions",
            actions: true,
            cell: (webhook) => (
              <>
                <Button size="sm" variant="outline" onClick={() => void sendTest(webhook.id)}>
                  Send test
                </Button>
                <Button
                  size="sm"
                  variant="outline"
                  onClick={() =>
                    void act(
                      () =>
                        api.patch(`/webhooks/${webhook.id}`, {
                          body: { active: !webhook.active },
                        }),
                      webhook.active ? "Paused." : "Resumed.",
                    )
                  }
                >
                  {webhook.active ? "Pause" : "Resume"}
                </Button>
                <Button
                  size="sm"
                  variant="ghost"
                  shape="square"
                  icon={IconTrash}
                  aria-label="Delete subscription"
                  onClick={() =>
                    void confirm({
                      title: "Delete this subscription?",
                      description:
                        "The receiver stops being told about anything. Deliveries already queued for it are dropped.",
                      consequences: [webhook.url, webhook.events.join(", ")],
                      confirmLabel: "Delete",
                      destructive: true,
                      run: () => act(() => api.delete(`/webhooks/${webhook.id}`), "Unsubscribed."),
                    })
                  }
                />
              </>
            ),
          },
        ]}
        empty={
          <SettingsEmpty
            icon={IconWebhook}
            title="No subscriptions"
            description="Nothing is listening to this CRM yet. Your SaaS subscribes to learn who looks after whom."
            action={
              config.webhooks.enabled ? (
                <Button
                  size="sm"
                  variant="primary"
                  icon={IconPlus}
                  onClick={() => onCreating(true)}
                >
                  Subscribe a receiver
                </Button>
              ) : undefined
            }
            hint="Deliveries are signed; verify the signature before trusting one."
          />
        }
      />

      <div className="space-y-2">
        <ErrorNote error={deliveries.error} />
        <DataTable
          title={selected ? "Deliveries for this subscription" : "Recent deliveries"}
          description="A delivery appears the moment an event matches one of the subscriptions above. The response column is the receiver's own answer."
          rows={deliveries.data?.entries ?? []}
          getRowId={(delivery) => delivery.id}
          columnToggle={false}
          columns={[
            {
              id: "status",
              header: "Status",
              cell: (delivery) => (
                <Badge
                  size="sm"
                  dot
                  variant={
                    delivery.status === "delivered"
                      ? "success"
                      : delivery.status === "pending"
                        ? "warning"
                        : "danger"
                  }
                >
                  {delivery.status}
                </Badge>
              ),
            },
            {
              id: "event",
              header: "Event",
              primary: true,
              className: "font-mono",
              cell: (delivery) => delivery.eventType,
            },
            {
              id: "response",
              header: "Response",
              cell: (delivery) => (
                <Text size="xs" tone="subtle" as="span" mono>
                  {delivery.responseStatus === null
                    ? (delivery.error ?? "—")
                    : `${delivery.responseStatus}${delivery.responseBody ? ` · ${truncate(delivery.responseBody, 60)}` : ""}`}
                </Text>
              ),
            },
            {
              id: "attempt",
              header: "Attempt",
              cell: (delivery) => (
                <Text size="xs" tone="subtle" as="span">
                  {delivery.attempt}
                </Text>
              ),
            },
            {
              id: "when",
              header: "When",
              align: "end",
              cell: (delivery) => (
                <Text size="xs" tone="subtle" as="span">
                  {formatRelative(delivery.createdAt)}
                </Text>
              ),
            },
            {
              id: "actions",
              header: "Actions",
              actions: true,
              cell: (delivery) => (
                <Button
                  size="sm"
                  variant="outline"
                  onClick={() =>
                    void act(
                      () => api.post(`/webhooks/deliveries/${delivery.id}/retry`),
                      "Replayed.",
                    )
                  }
                >
                  Replay
                </Button>
              ),
            },
          ]}
          empty={
            <SettingsEmpty
              icon={IconWebhook}
              title="Nothing delivered yet"
              description="A delivery appears the moment an event matches one of the subscriptions above."
              hint="Send test on a subscription is the fastest way to see one."
            />
          }
        />
      </div>

      <Dialog open={creating} onOpenChange={onCreating}>
        <Dialog.Content>
          <Dialog.Header>
            <Dialog.Title>New subscription</Dialog.Title>
            <Dialog.Description>
              Deliveries are signed with the secret; the receiver verifies the signature before
              trusting one.
            </Dialog.Description>
          </Dialog.Header>
          <Dialog.Body className="space-y-3">
            <Input
              label="URL"
              autoFocus
              value={url}
              placeholder="https://app.example.com/hooks/crm"
              description="https only; http://127.0.0.1 and http://localhost are allowed for a local receiver."
              onChange={(event) => setUrl(event.target.value)}
            />
            <Input
              label="Secret"
              type="password"
              autoComplete="off"
              value={secret}
              description="At least 16 characters. Stored encrypted; paste the same value into the receiver."
              onChange={(event) => setSecret(event.target.value)}
            />
            <ChoiceGroup label="Events">
              {config.webhooks.events.map((event) => (
                <Checkbox
                  key={event}
                  label={event}
                  checked={events.includes(event)}
                  onCheckedChange={(checked) => toggleEvent(event, checked === true)}
                />
              ))}
            </ChoiceGroup>
          </Dialog.Body>
          <Dialog.Footer>
            <Button variant="ghost" onClick={() => onCreating(false)}>
              Cancel
            </Button>
            <Button
              disabled={url.trim() === "" || secret.length < 16 || events.length === 0}
              onClick={() => void create()}
            >
              Subscribe
            </Button>
          </Dialog.Footer>
        </Dialog.Content>
      </Dialog>
    </div>
  );
}

function truncate(value: string, length: number): string {
  return value.length > length ? `${value.slice(0, length)}…` : value;
}
