/**
 * String helpers shared across modules.
 */

/**
 * Remove every trailing `character` without a regex.
 *
 * The obvious `replace(/x+$/, "")` backtracks quadratically on a string
 * built out of that character (CodeQL `js/polynomial-redos`). A loop from
 * the end is linear no matter what arrives, so every caller uses it.
 */
export function trimTrailing(value: string, character: string): string {
  let end = value.length;
  while (end > 0 && value[end - 1] === character) end--;
  return end === value.length ? value : value.slice(0, end);
}

/** Remove trailing slashes: configuration paths and origins, mostly. */
export function trimTrailingSlashes(value: string): string {
  return trimTrailing(value, "/");
}
