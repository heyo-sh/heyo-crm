import { CrmError } from "../errors";

/** A `limit`, an `offset` or another count from a caller: an integer within bounds, or a 422 naming it. */
export function boundedInteger(value: number, min: number, max: number, name: string): number {
  if (!Number.isInteger(value) || value < min || value > max) {
    throw CrmError.validation(`"${name}" has to be an integer between ${min} and ${max}.`);
  }
  return value;
}
