import { Button, Text, Tooltip } from "@heyo-sh/heyo-ui";
import { IconPlus, IconX } from "@tabler/icons-react";
import { useEffect, useId, useRef, useState } from "react";

/**
 * A select's choices, as a list to type into.
 *
 * One row a choice: Enter adds the next one below, Backspace in an empty
 * row removes it, ⌥↑ / ⌥↓ move it, and a paste of several lines becomes
 * several choices. What records store is the choice's value: made from the
 * label for a new choice (`In contact` → `in-contact`) and kept as it is
 * for a saved one, so relabelling a choice never strands a record. Where
 * the two differ, the value is shown beside the label.
 *
 * The draft keeps the choices as text — a line each, `value | Label` where
 * they differ — which is what the rest of the screen compares and sends,
 * so this is a view of it: its rows are rebuilt whenever the text changes
 * from outside (a discard, a save), and kept while it is typed into.
 */
export function ChoicesEditor({
  value,
  stored,
  disabled,
  onChange,
}: {
  value: string;
  /** The values the saved field already has: fixed, whatever the label says. */
  stored: string[];
  disabled: boolean;
  onChange: (text: string) => void;
}) {
  const labelId = useId();
  const counter = useRef(0);
  const inputs = useRef(new Map<string, HTMLInputElement | null>());
  const [focus, setFocus] = useState<string | null>(null);
  const make = (choice: { value: string; label: string }) => {
    counter.current += 1;
    return { id: `c${counter.current}`, ...choice };
  };
  // An empty list still has a row to type the first choice into.
  const rowsOf = (text: string) => {
    const read = readChoices(text);
    return (read.length > 0 ? read : [{ value: "", label: "" }]).map(make);
  };
  const [rows, setRows] = useState(() => rowsOf(value));
  const written = useRef(value);

  // Rebuilt from the text only when the text changed from outside.
  useEffect(() => {
    if (value === written.current) return;
    written.current = value;
    setRows(rowsOf(value));
  }, [value]);

  useEffect(() => {
    if (!focus) return;
    const input = inputs.current.get(focus);
    if (!input) return;
    input.focus();
    setFocus(null);
  }, [focus, rows]);

  const commit = (next: typeof rows) => {
    setRows(next);
    const text = writeChoices(next);
    written.current = text;
    onChange(text);
  };

  const relabel = (id: string, label: string) =>
    commit(
      rows.map((row) =>
        row.id !== id
          ? row
          : stored.includes(row.value)
            ? { ...row, label }
            : { ...row, label, value: choiceValue(label) },
      ),
    );

  const insertAfter = (id: string | null, labels: string[] = [""]) => {
    const index = id ? rows.findIndex((row) => row.id === id) + 1 : rows.length;
    const added = labels.map((label) => make({ label, value: choiceValue(label) }));
    commit([...rows.slice(0, index), ...added, ...rows.slice(index)]);
    setFocus(added.at(-1)?.id ?? null);
  };

  const remove = (id: string) => {
    const index = rows.findIndex((row) => row.id === id);
    const next = rows.filter((row) => row.id !== id);
    commit(next);
    setFocus(next[Math.max(0, index - 1)]?.id ?? null);
  };

  const move = (id: string, by: -1 | 1) => {
    const from = rows.findIndex((row) => row.id === id);
    const to = from + by;
    if (from < 0 || to < 0 || to >= rows.length) return;
    const next = [...rows];
    const [moved] = next.splice(from, 1);
    next.splice(to, 0, moved as (typeof rows)[number]);
    commit(next);
    setFocus(id);
  };

  const values = rows.map((row) => row.value).filter(Boolean);
  const twice = new Set(values.filter((entry, index) => values.indexOf(entry) !== index));

  return (
    <div role="group" aria-labelledby={labelId} className="space-y-2">
      <div>
        <span
          id={labelId}
          className="block text-sm leading-5 font-medium text-heyo-default select-none"
        >
          Choices
        </span>
        <Text size="xs" tone="subtle">
          What the form offers, in this order. Enter adds the next one.
        </Text>
      </div>
      <ul className="m-0 list-none divide-y divide-heyo-hairline rounded-lg bg-heyo-base p-0 ring-1 ring-heyo-line">
        {rows.map((row, index) => {
          const shown = row.label.trim();
          const differs = shown !== "" && row.value !== "" && row.value !== shown;
          return (
            <li key={row.id} className="flex items-center gap-2 py-1 pr-1 pl-3">
              <span
                aria-hidden
                className="w-4 shrink-0 text-right text-xs text-heyo-inactive tabular-nums"
              >
                {index + 1}
              </span>
              <input
                ref={(element) => {
                  inputs.current.set(row.id, element);
                }}
                aria-label={`Choice ${index + 1}`}
                value={row.label}
                disabled={disabled}
                placeholder="A choice"
                maxLength={100}
                className="h-7 min-w-0 flex-1 border-0 bg-transparent px-1 text-sm text-heyo-strong outline-none placeholder:text-heyo-inactive disabled:cursor-not-allowed"
                onChange={(event) => relabel(row.id, event.target.value)}
                onPaste={(event) => {
                  const lines = event.clipboardData
                    .getData("text")
                    .split(/\r?\n/)
                    .map((line) => line.trim())
                    .filter(Boolean);
                  if (lines.length < 2) return;
                  event.preventDefault();
                  const [first, ...rest] = lines;
                  const filled =
                    row.label.trim() === ""
                      ? rows.map((entry) =>
                          entry.id === row.id
                            ? {
                                ...entry,
                                label: first as string,
                                value: stored.includes(entry.value)
                                  ? entry.value
                                  : choiceValue(first as string),
                              }
                            : entry,
                        )
                      : rows;
                  const index = filled.findIndex((entry) => entry.id === row.id) + 1;
                  const added = (row.label.trim() === "" ? rest : lines).map((label) =>
                    make({ label, value: choiceValue(label) }),
                  );
                  commit([...filled.slice(0, index), ...added, ...filled.slice(index)]);
                  setFocus(added.at(-1)?.id ?? row.id);
                }}
                onKeyDown={(event) => {
                  if (event.altKey && (event.key === "ArrowUp" || event.key === "ArrowDown")) {
                    event.preventDefault();
                    event.stopPropagation();
                    move(row.id, event.key === "ArrowUp" ? -1 : 1);
                    return;
                  }
                  if (event.key === "Enter" && !event.metaKey && !event.ctrlKey) {
                    event.preventDefault();
                    insertAfter(row.id);
                    return;
                  }
                  if (event.key === "Backspace" && row.label === "" && rows.length > 1) {
                    event.preventDefault();
                    remove(row.id);
                  }
                }}
              />
              {twice.has(row.value) ? (
                <Text size="xs" as="span" className="shrink-0 text-heyo-danger">
                  listed twice
                </Text>
              ) : differs ? (
                <Tooltip content="What records store. It stays when the label changes.">
                  <span className="max-w-32 shrink-0 truncate font-mono text-[11px] text-heyo-subtle">
                    {row.value}
                  </span>
                </Tooltip>
              ) : null}
              <Button
                size="xs"
                variant="ghost"
                shape="square"
                icon={IconX}
                aria-label={`Remove ${shown || `choice ${index + 1}`}`}
                disabled={disabled}
                className="shrink-0 text-heyo-subtle"
                onClick={() => remove(row.id)}
              />
            </li>
          );
        })}
        <li className="py-1 pr-1 pl-1.5">
          <Button
            size="xs"
            variant="ghost"
            icon={IconPlus}
            disabled={disabled}
            onClick={() => insertAfter(null)}
          >
            Add choice
          </Button>
        </li>
      </ul>
    </div>
  );
}

/** The draft's text, a line a choice, read as rows — empty lines kept, as rows being typed. */
function readChoices(text: string): { value: string; label: string }[] {
  if (text === "") return [];
  return text.split("\n").map((line) => {
    const [value = "", label] = line.split("|").map((part) => part.trim());
    return { value, label: label || value };
  });
}

function writeChoices(rows: { value: string; label: string }[]): string {
  return rows
    .map((row) => {
      const label = row.label.trim();
      if (label === "") return "";
      return row.value === label || row.value === "" ? label : `${row.value} | ${label}`;
    })
    .join("\n");
}

/** What a new choice stores: its label, lowercased, accents folded, words joined by hyphens. */
function choiceValue(label: string): string {
  const value = label
    .normalize("NFKD")
    .replace(/[\u0300-\u036f]/g, "")
    .replaceAll("ł", "l")
    .replaceAll("Ł", "L")
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-+|-+$/g, "")
    .slice(0, 100);
  return value || label.trim();
}

export function choiceValues(options: Record<string, unknown>): string[] {
  const raw = options.options;
  if (!Array.isArray(raw)) return [];
  return raw.map((entry) =>
    typeof entry === "string" ? entry : String((entry as { value?: unknown }).value ?? ""),
  );
}
