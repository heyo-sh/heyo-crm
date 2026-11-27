import type { ApiKeyRecord, IssuedApiKey } from "@heyo-sh/heyo-crm/types";
import { Badge, Button, Checkbox, DataTable, Dialog, Input, Text } from "@heyo-sh/heyo-ui";
import { IconKey, IconPlus, IconRefresh } from "@tabler/icons-react";
import { useState } from "react";

import { api, mount } from "../../lib/api";
import { formatRelative } from "../../lib/format";
import { useAsync } from "../../lib/hooks";
import { usePanel } from "../../lib/panel";
import { toast } from "../../lib/toast";
import { ChoiceGroup, ErrorNote } from "../../components/chrome";
import { useConfirm } from "../../components/confirm";
import { PageLoader } from "../../components/page";
import { type CreatingProps, Secret, SettingsEmpty } from "./shared";

// ---------------------------------------------------------------------------
// API keys
// ---------------------------------------------------------------------------

/**
 * The keys the SaaS calls with.
 *
 * A key is shown once, carries the scopes it was issued with and never
 * more, and can never allocate a client, change a role or issue another
 * key — those are not scopes, so they cannot be granted by mistake.
 */
export function ApiKeys({ creating, onCreating }: CreatingProps) {
  const { config } = usePanel();
  const confirm = useConfirm();
  const [name, setName] = useState("");
  const [scopes, setScopes] = useState<string[]>(["events:write", "clients:read"]);
  const [issued, setIssued] = useState<IssuedApiKey | null>(null);

  const keys = useAsync(
    (signal) => api.get<{ keys: ApiKeyRecord[] }>("/auth/api-keys", { signal }),
    [],
  );

  const issue = async () => {
    try {
      const key = await api.post<IssuedApiKey>("/auth/api-keys", {
        body: { name: name.trim(), scopes },
      });
      // Closing first, then showing the key: two dialogs open at once is
      // the one way to lose a value that is shown exactly once.
      onCreating(false);
      setIssued(key);
      setName("");
      await keys.reload();
    } catch (error) {
      toast.error(error);
    }
  };

  // The same once-only dialog as issuing: the new value, and the old key
  // is already dead by the time it is on screen.
  const rotate = (key: ApiKeyRecord) =>
    confirm({
      title: `Rotate ${key.name}?`,
      description:
        "A new key with the same scopes replaces this one. The old value stops working the moment the new one is issued, so have the SaaS's secrets open.",
      consequences: [`${key.prefix}…${key.last4} is revoked`, key.scopes.join(", ")],
      confirmLabel: "Rotate",
      run: async () => {
        const fresh = await api.post<IssuedApiKey>(`/auth/api-keys/${key.id}/rotate`);
        setIssued(fresh);
        await keys.reload();
      },
    });

  const toggleScope = (scope: string, on: boolean) =>
    setScopes((current) =>
      on ? [...new Set([...current, scope])] : current.filter((entry) => entry !== scope),
    );

  if (keys.loading && !keys.data) return <PageLoader />;

  return (
    <div className="space-y-3">
      <ErrorNote error={keys.error} />

      <DataTable
        title="API keys"
        description="A key is shown once and stored as a hash. It holds exactly the scopes it was issued with: never allocation, never roles, never another key."
        rows={(keys.data?.keys ?? []).filter((key) => !key.revokedAt)}
        getRowId={(key) => key.id}
        columnToggle={false}
        columns={[
          {
            id: "name",
            header: "Name",
            primary: true,
            cell: (key) => key.name,
          },
          {
            id: "key",
            header: "Key",
            cell: (key) => (
              <Text size="xs" tone="subtle" mono>
                {key.prefix}…{key.last4}
              </Text>
            ),
          },
          {
            id: "scopes",
            header: "Scopes",
            cell: (key) => (
              <div className="flex flex-wrap gap-1">
                {key.scopes.map((scope) => (
                  <Badge key={scope} size="sm" variant="outline">
                    {scope}
                  </Badge>
                ))}
              </div>
            ),
          },
          {
            id: "last-used",
            header: "Last used",
            cell: (key) => (
              <Text size="sm" tone="subtle" as="span">
                {key.lastUsedAt ? formatRelative(key.lastUsedAt) : "never"}
              </Text>
            ),
          },
          {
            id: "actions",
            header: "Actions",
            actions: true,
            cell: (key) => (
              <>
                <Button
                  variant="outline"
                  size="sm"
                  icon={IconRefresh}
                  onClick={() => void rotate(key)}
                >
                  Rotate
                </Button>
                <Button
                  variant="ghost"
                  size="sm"
                  onClick={() =>
                    void confirm({
                      title: `Revoke ${key.name}?`,
                      description:
                        "Every request still using this key starts failing immediately. A revoked key cannot be brought back.",
                      consequences: [`${key.prefix}…${key.last4}`],
                      confirmLabel: "Revoke",
                      destructive: true,
                      run: async () => {
                        await api.delete(`/auth/api-keys/${key.id}`);
                        toast.success("Revoked.");
                        await keys.reload();
                      },
                    })
                  }
                >
                  Revoke
                </Button>
              </>
            ),
          },
        ]}
        empty={
          <SettingsEmpty
            icon={IconKey}
            title="No API keys"
            description="Your SaaS reports what clients did with a key, and reads who looks after them with the same one."
            action={
              <Button size="sm" variant="primary" icon={IconPlus} onClick={() => onCreating(true)}>
                New API key
              </Button>
            }
            hint="Send it as Authorization: Bearer."
          />
        }
      />

      <Dialog open={creating} onOpenChange={onCreating}>
        <Dialog.Content>
          <Dialog.Header>
            <Dialog.Title>New API key</Dialog.Title>
            <Dialog.Description>
              Name it after the thing that will hold it, and give it only the scopes that thing
              needs.
            </Dialog.Description>
          </Dialog.Header>
          <Dialog.Body className="space-y-3">
            <Input
              label="Name"
              autoFocus
              value={name}
              placeholder="production SaaS"
              description="Shown in this list and in the audit trail."
              onChange={(event) => setName(event.target.value)}
            />
            <ChoiceGroup label="Scopes">
              {config.auth.apiKeyScopes.map((scope) => (
                <Checkbox
                  key={scope}
                  label={scope}
                  description={scopeDescription[scope] ?? ""}
                  checked={scopes.includes(scope)}
                  onCheckedChange={(checked) => toggleScope(scope, checked === true)}
                />
              ))}
            </ChoiceGroup>
          </Dialog.Body>
          <Dialog.Footer>
            <Button variant="ghost" onClick={() => onCreating(false)}>
              Cancel
            </Button>
            <Button
              disabled={name.trim() === "" || scopes.length === 0}
              onClick={() => void issue()}
            >
              Issue key
            </Button>
          </Dialog.Footer>
        </Dialog.Content>
      </Dialog>

      <Dialog open={issued !== null} onOpenChange={(open) => !open && setIssued(null)}>
        <Dialog.Content>
          <Dialog.Header>
            <Dialog.Title>Copy this key</Dialog.Title>
            <Dialog.Description>
              It is shown once. The server keeps a hash, not the key.
            </Dialog.Description>
          </Dialog.Header>
          <Dialog.Body className="space-y-3">
            <Secret value={issued?.key ?? ""} label="API key" />
            <Text size="xs" tone="subtle">
              Send it as <span className="font-mono">Authorization: Bearer</span> to{" "}
              <span className="font-mono">{mount.basePath}/v1/…</span>. The contract is at{" "}
              <span className="font-mono">{mount.basePath}/openapi.json</span>.
            </Text>
          </Dialog.Body>
        </Dialog.Content>
      </Dialog>
    </div>
  );
}

const scopeDescription: Record<string, string> = {
  "clients:read": "Read a client, its lifecycle, status and owner.",
  "clients:write": "Upsert the fields the administrator allows. Never the owner, status or notes.",
  "events:write": "Report what a client did: registered, activated, subscribed, churned.",
};
