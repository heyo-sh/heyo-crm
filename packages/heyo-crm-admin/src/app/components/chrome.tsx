import { Text, cn } from "@heyo-sh/heyo-ui";
import { IconAlertTriangle } from "@tabler/icons-react";
import type { ReactNode } from "react";

/**
 * The inline error: one glyph, one sentence, where the mistake happened.
 *
 * Carried from the CMS panel. An `ApiError` arrives with its server message
 * and is shown as is; the server's sentences are written to be read by the
 * person who caused them.
 */
export function ErrorNote({ error, className }: { error: unknown; className?: string }) {
  if (!error) return null;
  const message = error instanceof Error ? error.message : String(error);
  return (
    <div
      role="alert"
      className={cn(
        "flex items-start gap-2 rounded-lg bg-heyo-danger-tint px-3 py-2 ring-1 ring-heyo-danger/25",
        className,
      )}
    >
      <IconAlertTriangle className="mt-px size-4 shrink-0 text-heyo-danger" />
      <Text size="sm" className="min-w-0 flex-1 break-words text-heyo-danger">
        {message}
      </Text>
    </div>
  );
}

/**
 * Several checkboxes under one caption: scopes, events.
 *
 * Not a `Field`. heyo-ui's `Field` is Base UI's, and Base UI's is the shell
 * for *one* control: every control inside it is labelled by the field's
 * label, so three checkboxes under `<Field label="Scopes">` are all called
 * "Scopes" to a screen reader and to a test, and their own labels become
 * decoration. A `fieldset` with a `legend` is what HTML has for a group —
 * each box keeps its name, the caption names the set — drawn with the
 * label's own type so the form reads as one.
 */
export function ChoiceGroup({
  label,
  children,
  className,
}: {
  label: string;
  children: ReactNode;
  className?: string;
}) {
  return (
    <fieldset className={cn("mx-0 w-full min-w-0 border-0 p-0", className)}>
      <legend className="m-0 flex items-center gap-1.5 p-0 text-sm leading-5 font-medium text-heyo-default select-none">
        {label}
      </legend>
      <div className="mt-1.5 flex flex-col gap-2 rounded-lg bg-heyo-control px-2.5 py-2 ring-1 ring-heyo-line">
        {children}
      </div>
    </fieldset>
  );
}
