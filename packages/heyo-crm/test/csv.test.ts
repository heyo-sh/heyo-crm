import { describe, expect, test } from "bun:test";

import { detectDelimiter, parseCsv, writeCsv } from "../src/imports/csv";

/**
 * The CSV reader and writer: what Excel and Google Sheets actually produce,
 * read without damage, and a report a spreadsheet cannot run as a formula.
 */
describe("parseCsv", () => {
  test("reads commas, quotes, doubled quotes, embedded newlines and CRLF", () => {
    const text =
      'name,email,notes\r\n"Kowalski, Jan",jan@x.pl,"said ""maybe""\nin March"\r\nAnna,anna@x.pl,\r\n';
    const parsed = parseCsv(text);
    expect(parsed.delimiter).toBe(",");
    expect(parsed.columns).toEqual(["name", "email", "notes"]);
    expect(parsed.rows).toEqual([
      ["Kowalski, Jan", "jan@x.pl", 'said "maybe"\nin March'],
      ["Anna", "anna@x.pl", ""],
    ]);
  });

  test("strips a BOM, detects a semicolon, and keeps Polish characters", () => {
    const text = '\uFEFFNazwa;E-mail;Firma\nZażółć Gęślą;zaz@x.pl;"Spółka; z o.o."\n';
    const parsed = parseCsv(text);
    expect(parsed.delimiter).toBe(";");
    expect(parsed.columns).toEqual(["Nazwa", "E-mail", "Firma"]);
    expect(parsed.rows).toEqual([["Zażółć Gęślą", "zaz@x.pl", "Spółka; z o.o."]]);
    expect(detectDelimiter("a\tb\tc\n1\t2\t3")).toBe("\t");
  });

  test("pads short rows, cuts long ones, names empty and repeated headers, drops blank lines", () => {
    const parsed = parseCsv("a,,a\n1,2\n\n4,5,6,7\n");
    expect(parsed.columns).toEqual(["a", "column_2", "a_2"]);
    expect(parsed.rows).toEqual([
      ["1", "2", ""],
      ["4", "5", "6"],
    ]);
  });

  test("refuses an empty file, a header-only file and one over the row limit, by count", () => {
    expect(() => parseCsv("")).toThrow(/empty/);
    expect(() => parseCsv("name,email\n")).toThrow(/no data rows/);
    const error = (() => {
      try {
        parseCsv("name\n" + "x\n".repeat(11), { maxRows: 10 });
      } catch (caught) {
        return caught as { status: number; details: unknown };
      }
      return null;
    })();
    expect(error).toMatchObject({ status: 422, details: { rows: 11, maxRows: 10 } });
  });
});

describe("writeCsv", () => {
  test("quotes what needs it and neutralises formula cells", () => {
    const csv = writeCsv([
      ["row", "status", "reason"],
      [1, "invalid", '=HYPERLINK("http://evil")'],
      [2, "skipped", "email: already exists, see row 1"],
      [3, "invalid", "+1 -2 @x\tok"],
    ]);
    expect(csv.split("\r\n")).toEqual([
      "row,status,reason",
      `1,invalid,"'=HYPERLINK(""http://evil"")"`,
      '2,skipped,"email: already exists, see row 1"',
      `3,invalid,'+1 -2 @x\tok`,
      "",
    ]);
    // Round trip: what was written is read back as the same cells, apostrophe included.
    const back = parseCsv(csv);
    expect(back.rows[0]).toEqual(["1", "invalid", `'=HYPERLINK("http://evil")`]);
  });
});
