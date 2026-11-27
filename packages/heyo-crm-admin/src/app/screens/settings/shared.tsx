import { CopyButton, Empty, Input } from "@heyo-sh/heyo-ui";
import type { ComponentProps } from "react";

/** What every tab is handed: the bar's button, and a way to close it. */
export interface CreatingProps {
  creating: boolean;
  onCreating: (open: boolean) => void;
}

export function SettingsEmpty(props: ComponentProps<typeof Empty>) {
  return (
    <div className="py-6">
      <Empty {...props} />
    </div>
  );
}

/**
 * A value that is shown once and has to leave the screen correctly.
 *
 * heyo-ui's `CopyButton` owns the "Copied" state and the timer, which is
 * the part that gets written three times in a codebase and differently
 * each time.
 */
export function Secret({ value, label }: { value: string; label: string }) {
  return (
    <Input
      label={label}
      readOnly
      value={value}
      className="font-mono text-xs"
      suffix={<CopyButton value={value} size="sm" />}
    />
  );
}
