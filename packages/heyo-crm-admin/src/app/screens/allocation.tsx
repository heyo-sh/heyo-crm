import type { AllocationBatch } from "@heyo-sh/heyo-crm/types";
import { Button } from "@heyo-sh/heyo-ui";

import { api } from "../lib/api";
import { formatDateTime } from "../lib/format";
import { useAsync } from "../lib/hooks";
import { usePanel } from "../lib/panel";
import { Link } from "../lib/router";
import { ErrorNote } from "../components/chrome";
import { Page, PageBar, PageBody, PageLoader } from "../components/page";
import { NotFound } from "./not-found";
import { RecordsList } from "./records-list";

/**
 * One allocation batch: the clients table filtered to exactly the records
 * it moved, under the batch's facts. The filter is the batch's items, so
 * a client reassigned since is still here — this is what happened, not
 * what is.
 *
 * Reached from a line of the activity on Home ("Allocated 25 clients to
 * Anna").
 */
export function BatchDetail({ id }: { id: string }) {
  const { config } = usePanel();
  const loaded = useAsync<{ batch: AllocationBatch }>(
    (signal) => api.get(`/allocations/${id}`, { signal }),
    [id],
  );
  const batch = loaded.data?.batch;
  const model = batch ? config.models.find((entry) => entry.slug === batch.model) : undefined;

  if (loaded.loading && !loaded.data) {
    return (
      <Page>
        <PageBar crumbs={[{ label: "Home", to: "/" }, { label: "…" }]} />
        <PageLoader />
      </Page>
    );
  }
  if (loaded.error || !batch || !model) {
    return (
      <Page>
        <PageBar crumbs={[{ label: "Home", to: "/" }, { label: "Allocation" }]} />
        <PageBody width="column">
          {loaded.error ? (
            <ErrorNote error={loaded.error} />
          ) : (
            <NotFound what={`allocation "${id}"`} />
          )}
        </PageBody>
      </Page>
    );
  }

  const who = (user: AllocationBatch["to"]) => user?.name ?? user?.email ?? "the pool";
  const sentence =
    batch.kind === "assign"
      ? `${who(batch.createdBy)} allocated ${batch.assigned} from the pool to ${who(batch.to)}`
      : batch.kind === "reassign"
        ? `${who(batch.createdBy)} reassigned ${batch.assigned} from ${who(batch.from)} to ${who(batch.to)}`
        : `${who(batch.createdBy)} released ${batch.assigned} from ${who(batch.from)} to the pool`;
  const title =
    batch.kind === "assign"
      ? `${batch.assigned} to ${who(batch.to)}`
      : batch.kind === "reassign"
        ? `${batch.assigned} to ${who(batch.to)}`
        : `${batch.assigned} back to the pool`;

  return (
    <RecordsList
      key={id}
      model={model}
      batch={batch}
      crumbs={[
        { label: "Home", to: "/" },
        {
          label: `Allocation: ${title}`,
          hint: `${sentence}, ${formatDateTime(batch.createdAt)}, from ${describeScope(batch)}. The table is exactly the records the batch moved, whoever owns them now.`,
        },
      ]}
      actions={
        <Button size="sm" variant="ghost" nativeButton={false} render={<Link to="/" />}>
          Back to Home
        </Button>
      }
    />
  );
}

/** The batch's scope in words: "a selection", "one import, 2 filters". */
function describeScope(batch: AllocationBatch): string {
  const scope = batch.scope;
  if (scope.kind === "ids") return "a selection";
  const parts: string[] = [];
  if (typeof scope.import === "string") parts.push("one import");
  if (typeof scope.view === "string") parts.push(`the ${scope.view} view`);
  if (typeof scope.search === "string") parts.push(`search "${scope.search}"`);
  if (Array.isArray(scope.filter) && scope.filter.length > 0)
    parts.push(`${scope.filter.length} filter${scope.filter.length === 1 ? "" : "s"}`);
  return parts.length === 0
    ? batch.kind === "assign"
      ? "the whole pool"
      : "their whole book"
    : parts.join(", ");
}
