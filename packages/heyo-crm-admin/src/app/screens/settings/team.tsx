import type {
  CrmUser,
  InviteResult,
  IssuedLink,
  RecordAccess,
  RecordScope,
  Role,
} from "@heyo-sh/heyo-crm/types";
import { Badge, Button, DataTable, Dialog, Field, Input, Select, Text } from "@heyo-sh/heyo-ui";
import { IconTrash, IconUserPlus } from "@tabler/icons-react";
import { useState } from "react";

import { api } from "../../lib/api";
import { formatRelative } from "../../lib/format";
import { useAsync } from "../../lib/hooks";
import { forgetMembers } from "../../lib/members";
import { usePanel } from "../../lib/panel";
import { toast } from "../../lib/toast";
import { ErrorNote } from "../../components/chrome";
import { useConfirm } from "../../components/confirm";
import { PageLoader } from "../../components/page";
import { type CreatingProps, Secret, SettingsEmpty } from "./shared";

const roles: Role[] = ["admin", "sales"];

/**
 * What a person may do here, as one choice: the two knobs a salesperson
 * has — edit or only read, their own records or all of them — and "no
 * access", which is the account deactivated. An administrator edits
 * everything or nothing.
 */
const salesAccess = [
  { value: "edit:own", label: "Edit own records" },
  { value: "edit:all", label: "Edit all records" },
  { value: "read:own", label: "Read-only, own records" },
  { value: "read:all", label: "Read-only, all records" },
];
const noAccess = { value: "none", label: "No access" };

function accessOf(user: CrmUser): string {
  if (user.status === "disabled") return noAccess.value;
  return user.role === "admin" ? "full" : `${user.access}:${user.scope}`;
}

function accessItems(user: CrmUser): { value: string; label: string }[] {
  const items = user.role === "admin" ? [{ value: "full", label: "Full access" }] : salesAccess;
  // An invitation is withdrawn, not deactivated: it has nothing to end.
  return user.status === "invited" ? items : [...items, noAccess];
}

/**
 * A select with a label over it, laid out exactly as `Input` lays its own
 * out — `Field`'s gap and `Label`'s type. Base UI wires the label to the
 * trigger through the field context, so clicking the label opens it.
 */
function LabelledSelect({
  label,
  value,
  onValueChange,
  options,
  description,
}: {
  label: string;
  value: string;
  onValueChange: (value: string) => void;
  options: string[];
  description?: string;
}) {
  const items = options.map((option) => ({ value: option, label: option }));
  return (
    <Field label={label} {...(description ? { description } : {})}>
      <Select value={value} items={items} onValueChange={(next) => onValueChange(String(next))}>
        <Select.Trigger aria-label={label} />
        <Select.Content items={items} />
      </Select>
    </Field>
  );
}

// ---------------------------------------------------------------------------
// Team
// ---------------------------------------------------------------------------

/**
 * The accounts, and the one way a new one comes to exist.
 *
 * There is no public registration after the first account: an administrator
 * creates an invitation to an address and copies a single-use, expiring link.
 * The CRM never sends email, so the link is shown here exactly once — and so is
 * a password reset link, minted from the same row.
 *
 * **Access** is per person, in one select: a salesperson edits or only
 * reads, their own records or all of them, and "No access" deactivates
 * the account — every session ends at once, and their records keep their
 * owner. Choosing any access again reactivates it. An administrator has
 * full access or none.
 *
 * The other actions follow the status. An active account can be handed a
 * reset link; a deactivated one removed; an invited one given a fresh link
 * or removed, which is how an invitation is withdrawn. Your own row offers
 * none of them: the engine refuses them anyway, and the last active
 * administrator cannot be deactivated or demoted — the server says so, in
 * the dialog, if it comes to that.
 */
export function Team({ creating, onCreating }: CreatingProps) {
  const { session } = usePanel();
  const confirm = useConfirm();
  const [email, setEmail] = useState("");
  const [name, setName] = useState("");
  const [role, setRole] = useState<Role>("sales");
  const [access, setAccess] = useState("edit:own");
  const [link, setLink] = useState<{
    title: string;
    description: string;
    label: string;
    url: string;
  } | null>(null);

  const users = useAsync(
    (signal) =>
      api.get<{ users: CrmUser[]; total: number }>("/users", {
        signal,
        query: { limit: 100 },
      }),
    [],
  );

  const showInvite = (result: InviteResult, fresh: boolean) =>
    setLink({
      title: fresh ? "Send this link" : "Send this new link",
      description: `${result.user.email} joins as ${result.user.role} by opening it. It is shown once, works once, and expires${fresh ? "" : "; the earlier link no longer works"}.`,
      label: "Invitation link",
      url: result.url,
    });

  const send = async () => {
    try {
      const result = await api.post<InviteResult>("/users/invite", {
        body: {
          email: email.trim(),
          role,
          ...(name.trim() === "" ? {} : { name: name.trim() }),
          ...(role === "sales" ? split(access) : {}),
        },
      });
      // The link comes back here and nowhere else.
      onCreating(false);
      showInvite(result, true);
      setEmail("");
      setName("");
      await users.reload();
    } catch (error) {
      toast.error(error);
    }
  };

  const reinvite = async (user: CrmUser) => {
    try {
      const result = await api.post<InviteResult>("/users/invite", {
        body: { email: user.email, role: user.role },
      });
      showInvite(result, false);
      await users.reload();
    } catch (error) {
      toast.error(error);
    }
  };

  const resetLink = async (user: CrmUser) => {
    try {
      const result = await api.post<IssuedLink>(`/users/${user.id}/reset-password`);
      setLink({
        title: "Send this reset link",
        description: `${user.email} chooses a new password by opening it. Using it signs out every session of the account. It is shown once, works once, and expires.`,
        label: "Reset link",
        url: result.url,
      });
    } catch (error) {
      toast.error(error);
    }
  };

  const changeRole = async (user: CrmUser, next: Role) => {
    try {
      await api.patch(`/users/${user.id}`, { body: { role: next } });
      toast.success("Role updated.");
      forgetMembers();
      await users.reload();
    } catch (error) {
      toast.error(error);
    }
  };

  const deactivate = (user: CrmUser) =>
    confirm({
      title: `Deactivate ${user.name ?? user.email}?`,
      description:
        "Access ends immediately, for every open session too. Their records keep their owner until you move them — nothing disappears. Choosing any access again reactivates the account.",
      consequences: [user.email],
      confirmLabel: "Deactivate",
      destructive: true,
      run: async () => {
        await api.patch(`/users/${user.id}`, { body: { status: "disabled" } });
        toast.success("Deactivated.");
        forgetMembers();
        await users.reload();
      },
    });

  /** One choice in the Access select: a narrower or wider book, or none. */
  const changeAccess = async (user: CrmUser, next: string) => {
    if (next === accessOf(user)) return;
    if (next === noAccess.value) {
      await deactivate(user);
      return;
    }
    const reactivating = user.status === "disabled";
    try {
      await api.patch(`/users/${user.id}`, {
        body: {
          ...(reactivating ? { status: "active" } : {}),
          ...(next === "full" ? {} : split(next)),
        },
      });
      toast.success(
        reactivating
          ? "Reactivated. They sign in with their existing password."
          : "Access updated. It applies to their next click.",
      );
      forgetMembers();
      await users.reload();
    } catch (error) {
      toast.error(error);
    }
  };

  const remove = (user: CrmUser) =>
    confirm({
      title:
        user.status === "invited"
          ? `Withdraw the invitation for ${user.email}?`
          : `Remove ${user.name ?? user.email}?`,
      description:
        user.status === "invited"
          ? "The link you sent stops working and the account is gone. You can invite the address again later."
          : "The account is removed. Clients, allocation history and the audit trail keep every reference to it.",
      consequences: [user.email],
      confirmLabel: user.status === "invited" ? "Withdraw" : "Remove",
      destructive: true,
      run: async () => {
        await api.delete(`/users/${user.id}`);
        toast.success(user.status === "invited" ? "Invitation withdrawn." : "Removed.");
        await users.reload();
      },
    });

  if (users.loading && !users.data) return <PageLoader />;

  const self = session.actor?.id;

  return (
    <div className="space-y-3">
      <ErrorNote error={users.error} />

      <DataTable
        title="Team"
        description="An invitation is a single-use link this panel shows once: the CRM never sends email. Access says what a salesperson may do and see; No access deactivates the account. The last active administrator cannot be deactivated or demoted."
        rows={users.data?.users ?? []}
        getRowId={(user) => user.id}
        columnToggle={false}
        columns={[
          {
            id: "name",
            header: "Name",
            primary: true,
            cell: (user) =>
              user.name ?? (
                <Text size="sm" tone="inactive" as="span">
                  —
                </Text>
              ),
          },
          {
            id: "email",
            header: "Email",
            cell: (user) => (
              <Text size="sm" tone="subtle" as="span">
                {user.email}
              </Text>
            ),
          },
          {
            id: "status",
            header: "Status",
            cell: (user) => (
              <Badge
                size="sm"
                variant={
                  user.status === "active"
                    ? "success"
                    : user.status === "invited"
                      ? "warning"
                      : "neutral"
                }
                dot
              >
                {user.status}
              </Badge>
            ),
          },
          {
            id: "role",
            header: "Role",
            cell: (user) => (
              <Select
                value={user.role}
                onValueChange={(next) => void changeRole(user, next as Role)}
                disabled={user.id === self}
              >
                <Select.Trigger size="sm" className="w-32" aria-label={`Role for ${user.email}`} />
                <Select.Content items={roles.map((name) => ({ value: name, label: name }))} />
              </Select>
            ),
          },
          {
            id: "access",
            header: "Access",
            cell: (user) => {
              const items = accessItems(user);
              return (
                <Select
                  value={accessOf(user)}
                  items={items}
                  onValueChange={(next) => void changeAccess(user, String(next))}
                  disabled={user.id === self}
                >
                  <Select.Trigger
                    size="sm"
                    className="w-48"
                    aria-label={`Access for ${user.email}`}
                  />
                  <Select.Content items={items} />
                </Select>
              );
            },
          },
          {
            id: "seen",
            header: "Last sign-in",
            cell: (user) => (
              <Text size="sm" tone="subtle" as="span">
                {user.lastLoginAt ? formatRelative(user.lastLoginAt) : "never"}
              </Text>
            ),
          },
          {
            id: "actions",
            header: "Actions",
            actions: true,
            cell: (user) => {
              if (user.id === self) return null;
              if (user.status === "active") {
                return (
                  <Button variant="outline" size="sm" onClick={() => void resetLink(user)}>
                    Reset password
                  </Button>
                );
              }
              return (
                <>
                  {user.status === "invited" ? (
                    <Button variant="outline" size="sm" onClick={() => void reinvite(user)}>
                      New link
                    </Button>
                  ) : null}
                  <Button
                    variant="ghost"
                    size="sm"
                    shape="square"
                    icon={IconTrash}
                    aria-label={
                      user.status === "invited"
                        ? `Withdraw invitation for ${user.email}`
                        : `Remove ${user.email}`
                    }
                    onClick={() => void remove(user)}
                  />
                </>
              );
            },
          },
        ]}
        empty={
          <SettingsEmpty
            icon={IconUserPlus}
            title="Only you, so far"
            description="Invite a salesperson to give them their own book of clients."
            action={
              <Button
                size="sm"
                variant="primary"
                icon={IconUserPlus}
                onClick={() => onCreating(true)}
              >
                Invite
              </Button>
            }
          />
        }
      />

      <Dialog open={creating} onOpenChange={onCreating}>
        <Dialog.Content>
          <Dialog.Header>
            <Dialog.Title>Invite to the team</Dialog.Title>
            <Dialog.Description>
              Creates the account and returns a single-use link that expires. The CRM never sends
              email; you pass the link on.
            </Dialog.Description>
          </Dialog.Header>
          <Dialog.Body className="space-y-3">
            <Input
              label="Email"
              type="email"
              autoFocus
              value={email}
              onChange={(event) => setEmail(event.target.value)}
            />
            <Input
              label="Name"
              optional
              value={name}
              onChange={(event) => setName(event.target.value)}
            />
            <LabelledSelect
              label="Role"
              value={role}
              onValueChange={(next) => setRole(next as Role)}
              options={roles}
              description="An administrator manages everything. A salesperson works records, with the access below."
            />
            {role === "sales" ? (
              <Field label="Access" description="Changeable at any time from this table.">
                <Select
                  value={access}
                  items={salesAccess}
                  onValueChange={(next) => setAccess(String(next))}
                >
                  <Select.Trigger aria-label="Access" />
                  <Select.Content items={salesAccess} />
                </Select>
              </Field>
            ) : null}
          </Dialog.Body>
          <Dialog.Footer>
            <Button variant="ghost" onClick={() => onCreating(false)}>
              Cancel
            </Button>
            <Button disabled={email.trim() === ""} onClick={() => void send()}>
              Create invitation
            </Button>
          </Dialog.Footer>
        </Dialog.Content>
      </Dialog>

      <Dialog open={link !== null} onOpenChange={(open) => !open && setLink(null)}>
        <Dialog.Content>
          <Dialog.Header>
            <Dialog.Title>{link?.title}</Dialog.Title>
            <Dialog.Description>{link?.description}</Dialog.Description>
          </Dialog.Header>
          <Dialog.Body>
            <Secret value={link?.url ?? ""} label={link?.label ?? "Link"} />
          </Dialog.Body>
        </Dialog.Content>
      </Dialog>
    </div>
  );
}

/** `read:own` → `{ access: "read", scope: "own" }`, for the API. */
function split(value: string): { access: RecordAccess; scope: RecordScope } {
  const [access, scope] = value.split(":");
  return { access: access === "read" ? "read" : "edit", scope: scope === "all" ? "all" : "own" };
}
