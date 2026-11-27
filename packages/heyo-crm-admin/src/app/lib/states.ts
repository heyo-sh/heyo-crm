import type { PanelField } from "@heyo-sh/heyo-crm/types";

type Tone = "neutral" | "info" | "success" | "warning" | "danger";

/**
 * The two states of a client, in colour.
 *
 * `status` is the salesperson's and `lifecycle` is the SaaS's; both are
 * fixed vocabularies the engine owns (`models/clients.ts`), so their tones
 * are fixed here and every badge of them — the table, the card — agrees.
 * Any other select is neutral: a choice an administrator made up has no
 * meaning the panel could colour.
 */
const tones: Record<string, Record<string, Tone>> = {
  status: {
    new: "neutral",
    "in-contact": "info",
    interested: "success",
    "no-contact": "warning",
    declined: "danger",
  },
  lifecycle: {
    lead: "neutral",
    registered: "info",
    active: "success",
    paying: "success",
    churned: "danger",
  },
};

export function choiceTone(field: PanelField, value: unknown): Tone {
  if (!field.locked && !field.system) return "neutral";
  return tones[field.name]?.[String(value)] ?? "neutral";
}

/**
 * A choice in words: its label when the field declares one, otherwise the
 * value with its hyphens turned back into spaces — `in-contact` reads as
 * "in contact".
 */
export function choiceLabel(field: PanelField, value: unknown): string {
  const options = Array.isArray(field.options.options) ? field.options.options : [];
  for (const option of options) {
    if (
      typeof option === "object" &&
      option !== null &&
      !Array.isArray(option) &&
      (option as { value?: unknown }).value === value
    ) {
      const label = (option as { label?: unknown }).label;
      if (typeof label === "string" && label) return label;
    }
  }
  return String(value).replaceAll("-", " ").replaceAll("_", " ");
}
