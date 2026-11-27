import type { ModelDefinition } from "@heyo-sh/heyo-crm/types";
import { Badge, Button, DataTable, Dialog, Input, Text } from "@heyo-sh/heyo-ui";
import { IconSchema } from "@tabler/icons-react";
import { useState } from "react";

import { api } from "../../lib/api";
import { formatRelative } from "../../lib/format";
import { useAsync } from "../../lib/hooks";
import { iconFor } from "../../lib/icons";
import { usePanel } from "../../lib/panel";
import { useRouter } from "../../lib/router";
import { toast } from "../../lib/toast";
import { ErrorNote } from "../../components/chrome";
import { IconPicker } from "../../components/icon-picker";
import { PageLoader } from "../../components/page";
import { type CreatingProps, SettingsEmpty } from "./shared";

// ---------------------------------------------------------------------------
// Models
// ---------------------------------------------------------------------------

/**
 * The models, archived ones included, and the way a new one comes to exist.
 *
 * Listed from `GET /models` rather than from `GET /panel`: the panel's
 * payload is what the sidebar and the forms draw, so it leaves archived
 * models out, and this is the one screen that has to show them. A row
 * opens the model's editor — fields, title, columns, archive.
 */
export function Models({ creating, onCreating }: CreatingProps) {
  const { reloadConfig } = usePanel();
  const { navigate } = useRouter();
  const [singular, setSingular] = useState("");
  const [plural, setPlural] = useState("");
  const [icon, setIcon] = useState("table");
  const [error, setError] = useState<unknown>(null);

  const models = useAsync(
    (signal) =>
      api.get<{ models: ModelDefinition[] }>("/models", {
        signal,
        query: { archived: true },
      }),
    [],
  );

  const create = async () => {
    setError(null);
    try {
      const { model } = await api.post<{ model: ModelDefinition }>("/models", {
        body: { singular: singular.trim(), plural: plural.trim(), icon },
      });
      onCreating(false);
      setSingular("");
      setPlural("");
      toast.success("Model created. Add its first field.");
      await reloadConfig();
      navigate(`/settings/models/${model.id}`);
    } catch (cause) {
      setError(cause);
    }
  };

  if (models.loading && !models.data) return <PageLoader />;

  return (
    <div className="space-y-3">
      <ErrorNote error={models.error} />

      <DataTable
        title="Models"
        description="What the CRM keeps: Clients, and any model you add — contracts, companies, deals. Each one is a table and a form, defined here and usable at once, without a deploy."
        rows={models.data?.models ?? []}
        getRowId={(model) => model.id}
        columnToggle={false}
        onRowClick={(model) => navigate(`/settings/models/${model.id}`)}
        columns={[
          {
            id: "model",
            header: "Model",
            primary: true,
            cell: (model) => {
              const Icon = iconFor(model.icon);
              return (
                <span className="flex items-center gap-2">
                  <Icon className="size-4 shrink-0 text-heyo-subtle" />
                  <span>{model.plural}</span>
                  {model.system ? (
                    <Badge size="sm" variant="outline">
                      built-in
                    </Badge>
                  ) : null}
                  {model.archivedAt ? (
                    <Badge size="sm" variant="neutral">
                      archived
                    </Badge>
                  ) : null}
                </span>
              );
            },
          },
          {
            id: "fields",
            header: "Fields",
            cell: (model) => {
              const live = model.fields.filter((field) => field.archivedAt === null);
              return (
                <span className="flex min-w-0 flex-col">
                  <Text size="sm" tone="subtle" as="span">
                    {live.length} field{live.length === 1 ? "" : "s"}
                  </Text>
                  <Text size="xs" tone="inactive" as="span" truncate>
                    {live.map((field) => field.label).join(", ") || "—"}
                  </Text>
                </span>
              );
            },
          },
          {
            id: "updated",
            header: "Changed",
            align: "end",
            cell: (model) => (
              <Text size="xs" tone="subtle" as="span" className="whitespace-nowrap">
                {formatRelative(model.updatedAt)}
              </Text>
            ),
          },
        ]}
        empty={
          <SettingsEmpty
            icon={IconSchema}
            title="No models"
            description="The built-in Clients model appears here once the database is migrated."
          />
        }
      />

      <Dialog open={creating} onOpenChange={onCreating}>
        <Dialog.Content>
          <Dialog.Header>
            <Dialog.Title>New model</Dialog.Title>
            <Dialog.Description>
              Name it, then add its fields. It is in the sidebar, with a table and a form, the
              moment it is saved.
            </Dialog.Description>
          </Dialog.Header>
          <Dialog.Body className="space-y-3">
            <Input
              label="Singular"
              autoFocus
              placeholder="Contract"
              value={singular}
              onChange={(event) => setSingular(event.target.value)}
            />
            <Input
              label="Plural"
              placeholder="Contracts"
              value={plural}
              description="What the sidebar calls them."
              onChange={(event) => setPlural(event.target.value)}
            />
            <IconPicker value={icon} onChange={setIcon} />
            <ErrorNote error={error} />
          </Dialog.Body>
          <Dialog.Footer>
            <Button variant="ghost" onClick={() => onCreating(false)}>
              Cancel
            </Button>
            <Button
              disabled={singular.trim() === "" || plural.trim() === ""}
              onClick={() => void create()}
            >
              Create model
            </Button>
          </Dialog.Footer>
        </Dialog.Content>
      </Dialog>
    </div>
  );
}
