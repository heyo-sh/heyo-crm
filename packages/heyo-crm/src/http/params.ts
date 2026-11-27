import { boundedInteger } from "../engine/paging";
import { CrmError } from "../errors";

/** Query-string scalars, read the same way on every route. */

export function integer(
  raw: string | null,
  name: string,
  min: number,
  max: number,
): number | undefined {
  if (raw === null || raw.trim().length === 0) return undefined;
  return boundedInteger(Number(raw), min, max, name);
}

/**
 * `?flag`, `?flag=true` and `?flag=1` all mean yes.
 *
 * A bare `?permanent` with no value is what somebody types, and reading it
 * as "false" would make a destructive flag silently do nothing.
 */
export function boolean(raw: string | null, name: string): boolean | undefined {
  if (raw === null) return undefined;
  if (raw === "" || raw === "true" || raw === "1") return true;
  if (raw === "false" || raw === "0") return false;
  throw CrmError.validation(`"${name}" has to be true or false.`);
}
