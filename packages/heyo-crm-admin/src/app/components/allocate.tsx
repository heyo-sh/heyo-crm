import type {
  AllocationBatch,
  AllocationKind,
  AllocationPreview,
  AllocationResult,
  CrmUser,
  PanelModel,
} from "@heyo-sh/heyo-crm/types";
import { Badge, Button, Dialog, NumberField, Select, Text } from "@heyo-sh/heyo-ui";
import { useEffect, useMemo, useState } from "react";

import { api, ApiError } from "../lib/api";
import { useAsync } from "../lib/hooks";
import { usePanel } from "../lib/panel";
import { ErrorNote } from "./chrome";

/**
 * The allocation dialog: exactly N to one person, or nothing.
 *
 * The CRM's central operation, so it is one dialog and not three menu
 * items: the kind — assign from the pool, reassign, release — the people,
 * and a number taken from the whole result the table is showing. Ticked
 * rows are moved by changing their owner field instead
 * (`bulk-edit.tsx`), which the engine writes as the same allocations.
 * What the dialog says before the
 * button is pressed comes from `POST /allocations/preview`: how many are
 * eligible *right now* in exactly this scope, counted by the engine with
 * the same rule the commit applies. It reserves nothing, and the sentence
 * under the number says so.
 *
 * One idempotency key per opening. A confirm whose response was lost to
 * the network is pressed again and answers the batch the first press
 * made; a dialog closed and reopened is a new intention and a new key.
 *
 * The 409 that matters — `allocation_short`, the pool moved under the
 * number — stays in the dialog with the fresh count, so the administrator
 * decides with the true number in front of them rather than reading a
 * toast over a table that has already reloaded.
 */
export interface AllocationScopeInput {
  search?: string;
  /** The `filter` JSON the table sends, already serialised. */
  filter?: string;
  /** The records one import created or updated. */
  import?: string;
  view?: string;
}

export function AllocateDialog({
  open,
  onOpenChange,
  model,
  scope,
  initialKind,
  initialFrom,
  describeScope,
  onDone,
}: {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  model: PanelModel;
  /** The table's query, for the `count` form. */
  scope?: AllocationScopeInput;
  initialKind?: AllocationKind;
  /** The owner the table is filtered to, if one. */
  initialFrom?: string;
  /** The scope in words, for the dialog's first line. */
  describeScope?: string;
  onDone: (result: AllocationResult) => void | Promise<void>;
}) {
  const { config } = usePanel();
  const [kind, setKind] = useState<AllocationKind>(initialKind ?? "assign");
  const [to, setTo] = useState("");
  const [from, setFrom] = useState(initialFrom ?? "");
  const [count, setCount] = useState<number | null>(null);
  const [key, setKey] = useState("");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<unknown>(null);
  const limit = config.allocations.limit;

  // A fresh intention each time it opens: the key, the kind, the number.
  useEffect(() => {
    if (!open) return;
    setKey(crypto.randomUUID());
    setKind(initialKind ?? (initialFrom ? "reassign" : "assign"));
    setFrom(initialFrom ?? "");
    setTo("");
    setCount(null);
    setError(null);
  }, [open, initialKind, initialFrom]);

  const team = useAsync<{ users: CrmUser[] }>(
    async (signal) => (open ? api.get("/users", { signal, query: { limit: 200 } }) : { users: [] }),
    [open],
  );
  const people = team.data?.users ?? [];
  const active = people.filter((user) => user.status === "active");
  const recipients = active
    .filter((user) => user.id !== from)
    .map((user) => ({ value: user.id, label: user.name ?? user.email }));
  // Anyone who could own a record, deactivated included: releasing a
  // leaver's book is what the release action is for.
  const owners = people
    .filter((user) => user.status !== "invited")
    .map((user) => ({
      value: user.id,
      label: `${user.name ?? user.email}${user.status === "disabled" ? " (deactivated)" : ""}`,
    }));

  const needsTo = kind !== "release";
  const needsFrom = kind !== "assign";
  const peopleReady = (!needsTo || to !== "") && (!needsFrom || from !== "");

  /** The request, as the engine takes it; `null` while the form is not whole. */
  const request = useMemo(() => {
    if (!peopleReady) return null;
    return {
      model: model.slug,
      kind,
      ...(needsTo ? { to } : {}),
      ...(needsFrom ? { from } : {}),
      count: count ?? 1,
      scope: {
        ...(scope?.search ? { search: scope.search } : {}),
        ...(scope?.filter ? { filter: JSON.parse(scope.filter) as unknown } : {}),
        ...(scope?.import ? { import: scope.import } : {}),
        ...(scope?.view ? { view: scope.view } : {}),
      },
    };
  }, [
    peopleReady,
    model.slug,
    kind,
    needsTo,
    to,
    needsFrom,
    from,
    count,
    scope?.search,
    scope?.filter,
    scope?.import,
    scope?.view,
  ]);

  // The count depends on the kind and the people, not on the number asked
  // for, so the preview is keyed without `count` and does not refetch on
  // every keystroke in the number field.
  const previewKey = request ? JSON.stringify({ ...request, count: undefined }) : null;
  const preview = useAsync<AllocationPreview | null>(
    async (signal) =>
      open && request
        ? api.post<AllocationPreview>("/allocations/preview", {
            signal,
            body: { ...request, count: 1 },
          })
        : null,
    [open, previewKey],
  );
  const available = preview.data?.available ?? null;
  const max = Math.min(limit, available ?? limit);
  const requested = count ?? 0;
  const fits = available !== null && requested > 0 && requested <= available && requested <= limit;

  const toName =
    active.find((user) => user.id === to)?.name ??
    active.find((user) => user.id === to)?.email ??
    "";
  const fromName =
    people.find((user) => user.id === from)?.name ??
    people.find((user) => user.id === from)?.email ??
    "";
  const noun = requested === 1 ? model.singular.toLowerCase() : model.plural.toLowerCase();
  const verb = kind === "assign" ? "Allocate" : kind === "reassign" ? "Reassign" : "Release";
  const label = `${verb} ${requested || ""} ${requested ? noun : ""}`.replace(/\s+/g, " ").trim();

  const confirm = async () => {
    if (!request || !fits) return;
    setBusy(true);
    setError(null);
    try {
      const result = await api.post<AllocationResult>("/allocations", {
        body: { ...request, idempotencyKey: key },
      });
      onOpenChange(false);
      await onDone(result);
    } catch (cause) {
      // The pool moved: the fresh number is in `details`, and the preview
      // is asked again so the field's ceiling follows it.
      if (cause instanceof ApiError && cause.code === "allocation_short") void preview.reload();
      setError(cause);
    } finally {
      setBusy(false);
    }
  };

  return (
    <Dialog open={open} onOpenChange={onOpenChange}>
      <Dialog.Content size="sm">
        <Dialog.Header>
          <Dialog.Title>{`${verb} ${model.plural.toLowerCase()}`}</Dialog.Title>
          <Dialog.Description>
            {`From everything the table matches${describeScope ? ` — ${describeScope}` : ""}, oldest first. Exactly the number asked for, or nothing.`}
          </Dialog.Description>
        </Dialog.Header>
        <Dialog.Body className="space-y-3">
          {/*
           * `items` on the root as well as on the content: Base UI shows
           * the raw value until the list has been opened once unless the
           * root knows the labels, and a dialog that opens on "reassign"
           * has to say so in words.
           */}
          <Select
            value={kind}
            items={kinds}
            onValueChange={(next) => {
              setKind(next as AllocationKind);
              setError(null);
            }}
          >
            <Select.Trigger aria-label="Action" />
            <Select.Content items={kinds} />
          </Select>

          {needsFrom ? (
            <Select
              value={from}
              items={owners}
              onValueChange={(next) => {
                setFrom(String(next ?? ""));
                setError(null);
              }}
            >
              <Select.Trigger aria-label="From" placeholder="Whose records" />
              <Select.Content items={owners} />
            </Select>
          ) : null}

          {needsTo ? (
            <Select
              value={to}
              items={recipients}
              onValueChange={(next) => {
                setTo(String(next ?? ""));
                setError(null);
              }}
            >
              <Select.Trigger aria-label="To" placeholder="Choose a salesperson" />
              <Select.Content items={recipients} />
            </Select>
          ) : null}

          <NumberField
            label="How many"
            aria-label="How many"
            value={count}
            min={1}
            max={max}
            step={1}
            placeholder={available === null ? "…" : String(Math.min(available, limit))}
            onValueChange={(next) => {
              setCount(next === null ? null : Math.trunc(next));
              setError(null);
            }}
            description={`Up to ${limit.toLocaleString()} per batch. Larger pools go in several batches.`}
          />

          {/* The count, true at the moment it was asked, and said so. */}
          <div className="flex flex-wrap items-center gap-2 rounded-lg bg-heyo-recessed px-3 py-2 ring-1 ring-heyo-line">
            {!peopleReady ? (
              <Text size="xs" tone="subtle">
                Choose {needsFrom && from === "" ? "whose records" : "the recipient"} to see how
                many are eligible.
              </Text>
            ) : preview.loading && available === null ? (
              <Text size="xs" tone="subtle">
                Counting…
              </Text>
            ) : preview.error ? (
              <ErrorNote error={preview.error} className="w-full" />
            ) : (
              <>
                <Badge variant={fits || requested === 0 ? "neutral" : "warning"} size="sm">
                  {available ?? 0}
                </Badge>
                <Text size="xs" tone="subtle" className="flex-1">
                  {`eligible right now${kind === "assign" ? " in the pool" : fromName ? ` among ${fromName}'s` : ""}. Nothing is reserved; the commit checks again.`}
                </Text>
              </>
            )}
          </div>

          <ErrorNote error={error} />
        </Dialog.Body>
        <Dialog.Footer>
          <Button variant="ghost" disabled={busy} onClick={() => onOpenChange(false)}>
            Cancel
          </Button>
          <Button
            variant={kind === "release" ? "destructive-secondary" : "primary"}
            loading={busy}
            disabled={!fits || busy}
            onClick={() => void confirm()}
          >
            {label}
            {needsTo && toName ? ` to ${toName}` : ""}
          </Button>
        </Dialog.Footer>
      </Dialog.Content>
    </Dialog>
  );
}

const kinds = [
  { value: "assign", label: "Allocate from the pool" },
  { value: "reassign", label: "Reassign from one person to another" },
  { value: "release", label: "Release to the pool" },
];

/** "Allocated 100 to Anna", for the toast after a batch. */
export function describeBatch(batch: AllocationBatch): string {
  const who = (user: AllocationBatch["to"]) => user?.name ?? user?.email ?? "somebody";
  switch (batch.kind) {
    case "assign":
      return `Allocated ${batch.assigned} to ${who(batch.to)}.`;
    case "reassign":
      return `Reassigned ${batch.assigned} from ${who(batch.from)} to ${who(batch.to)}.`;
    default:
      return `Released ${batch.assigned} from ${who(batch.from)} to the pool.`;
  }
}
