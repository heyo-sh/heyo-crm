import { CrmError } from "../errors";

/**
 * CSV, read and written, with no dependency.
 *
 * Read: UTF-8 with or without a BOM; comma, semicolon or tab, detected
 * from the header line; quoted cells with `""` escapes and newlines inside
 * them; CRLF or LF. Written: the report, with every cell that a spreadsheet
 * would run as a formula neutralised. Both follow RFC 4180 where it
 * speaks and Excel where it does not.
 */

export interface ParsedCsv {
  delimiter: string;
  /** Header cells, trimmed; an empty one is `column_N`, a repeat gets `_2`. */
  columns: string[];
  /** Data rows, each padded or cut to the header's width. */
  rows: string[][];
}

export interface ParseOptions {
  /** Forces a delimiter instead of detecting one. */
  delimiter?: string;
  /** Refused with a 422 when exceeded; the count is in the message. */
  maxRows?: number;
}

const candidates = [",", ";", "\t"];

export function parseCsv(text: string, options: ParseOptions = {}): ParsedCsv {
  const source = text.charCodeAt(0) === 0xfeff ? text.slice(1) : text;
  const delimiter = options.delimiter ?? detectDelimiter(source);
  const records = split(source, delimiter);

  // A line of nothing — the trailing newline, a blank line in the middle —
  // is not a row.
  const kept = records.filter((cells) => cells.some((cell) => cell.trim().length > 0));
  const header = kept.shift();
  if (!header) {
    throw CrmError.validation(
      "The file is empty: it needs a header row and at least one row of data.",
    );
  }
  if (options.maxRows !== undefined && kept.length > options.maxRows) {
    throw CrmError.validation(
      `The file has ${kept.length} rows; the limit is ${options.maxRows}. Split it and import the parts.`,
      { rows: kept.length, maxRows: options.maxRows },
    );
  }
  if (kept.length === 0) {
    throw CrmError.validation("The file has a header row and no data rows.");
  }

  const columns = headerNames(header);
  const width = columns.length;
  const rows = kept.map((cells) => {
    if (cells.length === width) return cells;
    if (cells.length > width) return cells.slice(0, width);
    return [...cells, ...new Array<string>(width - cells.length).fill("")];
  });
  return { delimiter, columns, rows };
}

/**
 * The delimiter the header line uses most, outside quotes.
 *
 * Excel in a Polish locale writes semicolons; Google Sheets writes commas;
 * a tab-separated export is rarer but real. Counted on the first line
 * only, which is the header and never has a newline inside a cell.
 */
export function detectDelimiter(text: string): string {
  const firstLine = text.slice(0, firstLineEnd(text));
  let best = ",";
  let bestCount = -1;
  for (const candidate of candidates) {
    let count = 0;
    let quoted = false;
    for (const character of firstLine) {
      if (character === '"') quoted = !quoted;
      else if (!quoted && character === candidate) count += 1;
    }
    if (count > bestCount) {
      best = candidate;
      bestCount = count;
    }
  }
  return best;
}

function firstLineEnd(text: string): number {
  let quoted = false;
  for (let index = 0; index < text.length; index += 1) {
    const character = text[index];
    if (character === '"') quoted = !quoted;
    else if (!quoted && (character === "\n" || character === "\r")) return index;
  }
  return text.length;
}

/** The state machine: one pass, one character at a time. */
function split(text: string, delimiter: string): string[][] {
  const records: string[][] = [];
  let row: string[] = [];
  let cell = "";
  let quoted = false;
  let index = 0;

  while (index < text.length) {
    const character = text[index] as string;
    if (quoted) {
      if (character === '"') {
        if (text[index + 1] === '"') {
          cell += '"';
          index += 2;
          continue;
        }
        quoted = false;
        index += 1;
        continue;
      }
      cell += character;
      index += 1;
      continue;
    }
    if (character === '"') {
      // A quote opens a quoted section anywhere in a cell: `ab"c,d"` is
      // what a hand-edited file looks like, and reading it as `abc,d`
      // beats refusing the row.
      quoted = true;
      index += 1;
      continue;
    }
    if (character === delimiter) {
      row.push(cell);
      cell = "";
      index += 1;
      continue;
    }
    if (character === "\r" || character === "\n") {
      row.push(cell);
      records.push(row);
      row = [];
      cell = "";
      index += character === "\r" && text[index + 1] === "\n" ? 2 : 1;
      continue;
    }
    cell += character;
    index += 1;
  }
  if (cell.length > 0 || row.length > 0) {
    row.push(cell);
    records.push(row);
  }
  return records;
}

function headerNames(header: string[]): string[] {
  const seen = new Map<string, number>();
  return header.map((raw, index) => {
    const base = raw.trim().length > 0 ? raw.trim() : `column_${index + 1}`;
    const count = seen.get(base) ?? 0;
    seen.set(base, count + 1);
    return count === 0 ? base : `${base}_${count + 1}`;
  });
}

// ---------------------------------------------------------------------------
// Writing
// ---------------------------------------------------------------------------

/**
 * A CSV from rows of cells, safe to open in a spreadsheet.
 *
 * A cell that starts with `=`, `+`, `-`, `@` or a tab is a formula to
 * Excel and LibreOffice, and a report that quoted a reason like
 * `=HYPERLINK(...)` verbatim would run it on the administrator's machine.
 * Such cells get a leading apostrophe, which spreadsheets read as "text",
 * and every cell that needs it is quoted.
 */
export function writeCsv(rows: (string | number | null)[][]): string {
  return rows.map((row) => row.map(encodeCell).join(",")).join("\r\n") + "\r\n";
}

function encodeCell(value: string | number | null): string {
  if (value === null || value === undefined) return "";
  let text = String(value);
  if (/^[=+\-@\t\r]/.test(text)) text = `'${text}`;
  if (/[",\r\n]/.test(text)) return `"${text.replaceAll('"', '""')}"`;
  return text;
}
