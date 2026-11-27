import { Button, Dialog, Input } from "@heyo-sh/heyo-ui";
import { useState, type FormEvent } from "react";

import { api } from "../lib/api";
import { toast } from "../lib/toast";
import { ErrorNote } from "./chrome";

/**
 * Your own password, from the ⌘K palette ("Change password").
 *
 * The current password is asked for because the server demands it: a
 * session left open on a shared machine must not be enough to lock its
 * owner out. The server ends every *other* session on success and keeps
 * this one, so the dialog closes and nothing else moves.
 *
 * The mismatch is checked on submit, as on every screen that sets a
 * password; the error from the server stays inside the dialog, beside
 * the fields it is about.
 */
export function ChangePasswordDialog({
  open,
  onOpenChange,
}: {
  open: boolean;
  onOpenChange: (open: boolean) => void;
}) {
  const [current, setCurrent] = useState("");
  const [password, setPassword] = useState("");
  const [confirm, setConfirm] = useState("");
  const [submitted, setSubmitted] = useState(false);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<unknown>(null);

  const mismatch = submitted && confirm !== password;

  const reset = () => {
    setCurrent("");
    setPassword("");
    setConfirm("");
    setSubmitted(false);
    setError(null);
    setBusy(false);
  };

  const submit = async (event: FormEvent) => {
    event.preventDefault();
    setSubmitted(true);
    if (password !== confirm) return;
    setBusy(true);
    setError(null);
    try {
      await api.post("/auth/password/change", { body: { current, password } });
      toast.success("Password changed. Your other sessions were signed out.");
      reset();
      onOpenChange(false);
    } catch (cause) {
      setError(cause);
      setBusy(false);
    }
  };

  return (
    <Dialog
      open={open}
      onOpenChange={(next) => {
        if (!next) reset();
        onOpenChange(next);
      }}
    >
      <Dialog.Content>
        <form onSubmit={submit}>
          <Dialog.Header>
            <Dialog.Title>Change password</Dialog.Title>
            <Dialog.Description>
              Every other session of your account is signed out; this one stays.
            </Dialog.Description>
          </Dialog.Header>
          <Dialog.Body className="space-y-3">
            <Input
              label="Current password"
              type="password"
              autoFocus
              required
              autoComplete="current-password"
              value={current}
              onChange={(event) => setCurrent(event.target.value)}
            />
            <Input
              label="New password"
              type="password"
              required
              autoComplete="new-password"
              value={password}
              onChange={(event) => setPassword(event.target.value)}
            />
            <Input
              label="Repeat new password"
              type="password"
              required
              autoComplete="new-password"
              value={confirm}
              {...(mismatch ? { error: "The two passwords are not the same." } : {})}
              onChange={(event) => setConfirm(event.target.value)}
            />
            <ErrorNote error={error} />
          </Dialog.Body>
          <Dialog.Footer>
            <Button type="button" variant="ghost" onClick={() => onOpenChange(false)}>
              Cancel
            </Button>
            <Button
              type="submit"
              loading={busy}
              disabled={current === "" || password === "" || confirm === ""}
            >
              Change password
            </Button>
          </Dialog.Footer>
        </form>
      </Dialog.Content>
    </Dialog>
  );
}
