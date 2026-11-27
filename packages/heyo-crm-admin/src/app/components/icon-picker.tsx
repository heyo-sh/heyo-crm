import { cn } from "@heyo-sh/heyo-ui";

import { iconFor, modelIcons } from "../lib/icons";

/**
 * A model's icon, chosen by looking at it.
 *
 * The picture is the choice, so the choice is a grid of them, with the
 * name kept for the screen reader and the tooltip.
 */
export function IconPicker({
  value,
  onChange,
  label = "Icon",
  bare,
  disabled,
}: {
  value: string;
  onChange: (name: string) => void;
  label?: string;
  /** Just the grid, for a row that draws its own label beside it. */
  bare?: boolean;
  disabled?: boolean;
}) {
  const grid = (
    <div
      role="radiogroup"
      aria-label={label}
      aria-disabled={disabled || undefined}
      className={cn(
        "grid grid-cols-7 gap-1 rounded-lg bg-heyo-control p-1 ring-1 ring-heyo-line",
        !bare && "mt-1.5",
      )}
    >
      {modelIcons.map((name) => {
        const Icon = iconFor(name);
        const selected = name === value;
        return (
          <button
            key={name}
            type="button"
            role="radio"
            aria-checked={selected}
            aria-label={name}
            title={name}
            disabled={disabled}
            onClick={() => onChange(name)}
            className={cn(
              "flex h-8 cursor-pointer items-center justify-center rounded-md border-0 bg-transparent heyo-focus",
              "text-heyo-subtle transition-colors duration-100 ease-heyo hover:bg-heyo-tint hover:text-heyo-default",
              "disabled:cursor-not-allowed disabled:hover:bg-transparent",
              selected && "bg-heyo-base text-heyo-strong shadow-sm ring-1 ring-heyo-line",
            )}
          >
            <Icon className="size-4" />
          </button>
        );
      })}
    </div>
  );
  if (bare) return grid;
  return (
    <fieldset className="mx-0 w-full min-w-0 border-0 p-0">
      <legend className="m-0 p-0 text-sm leading-5 font-medium text-heyo-default select-none">
        {label}
      </legend>
      {grid}
    </fieldset>
  );
}
