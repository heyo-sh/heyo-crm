import { describe, expect, test } from "bun:test";

import { CrmError } from "../src/errors";
import {
  FieldValueError,
  describeFieldTypes,
  fieldType,
  registeredFieldTypes,
} from "../src/fields";

/**
 * The field type registry: thirteen types, each parsing leniently where a
 * CSV or an API client would reasonably send the other shape and strictly
 * where leniency would hide a mistake. These are the rules every model —
 * built-in or created from a form — validates its values by.
 */
describe("field types", () => {
  test("the vocabulary is the twelve built-in types, and a team member", () => {
    expect(registeredFieldTypes()).toEqual([
      "text",
      "textarea",
      "number",
      "boolean",
      "date",
      "datetime",
      "email",
      "phone",
      "url",
      "select",
      "multiselect",
      "relation",
      "user",
    ]);
    const described = describeFieldTypes();
    expect(described.find((type) => type.type === "email")).toMatchObject({
      unique: true,
      indexed: true,
      options: "none",
    });
    expect(described.find((type) => type.type === "multiselect")).toMatchObject({
      unique: false,
      indexed: false,
      options: "choices",
    });
    expect(described.find((type) => type.type === "relation")).toMatchObject({
      options: "relation",
      convertibleTo: [],
    });
    expect(() => fieldType("richText")).toThrow(CrmError);
  });

  test("text trims and honours its bounds; textarea keeps inner whitespace", () => {
    expect(fieldType("text").parse("  Jan  ", {})).toBe("Jan");
    expect(fieldType("text").parse(42, {})).toBe("42");
    expect(() => fieldType("text").parse("ab", { minLength: 3 })).toThrow(FieldValueError);
    expect(() => fieldType("text").parse("abcd", { maxLength: 3 })).toThrow(/longer than 3/);
    expect(() => fieldType("text").parse({ a: 1 }, {})).toThrow(/has to be text/);
    expect(fieldType("textarea").parse("line 1\n\n  line 2  \n", {})).toBe("line 1\n\n  line 2");
    expect(fieldType("text").parseOptions({ maxLength: 10, placeholder: " hint " })).toEqual({
      maxLength: 10,
      placeholder: "hint",
    });
    expect(() => fieldType("text").parseOptions({ maxLength: 0 })).toThrow(CrmError);
  });

  test("number reads strings with a comma, refuses words and respects integer/min/max", () => {
    const number = fieldType("number");
    expect(number.parse("1 200,50", {})).toBe(1200.5);
    expect(number.parse(7, { integer: true })).toBe(7);
    expect(() => number.parse("7.5", { integer: true })).toThrow(/whole number/);
    expect(() => number.parse("abc", {})).toThrow(/has to be a number/);
    expect(() => number.parse(-1, { min: 0 })).toThrow(/at least 0/);
    expect(() => number.parse(11, { max: 10 })).toThrow(/more than 10/);
    expect(() => number.parseOptions({ min: 5, max: 1 })).toThrow(CrmError);
  });

  test("boolean understands the words a spreadsheet uses", () => {
    const boolean = fieldType("boolean");
    for (const yes of [true, 1, "true", "Yes", "tak", "1"])
      expect(boolean.parse(yes, {})).toBe(true);
    for (const no of [false, 0, "false", "NO", "nie", "0"])
      expect(boolean.parse(no, {})).toBe(false);
    expect(() => boolean.parse("maybe", {})).toThrow(FieldValueError);
  });

  test("date is a calendar day, datetime an instant in UTC", () => {
    const date = fieldType("date");
    expect(date.parse("2026-03-01", {})).toBe("2026-03-01");
    expect(date.parse("2026-03-01T22:15:00+02:00", {})).toBe("2026-03-01");
    expect(() => date.parse("2026-02-30", {})).toThrow(/calendar date/);
    expect(() => date.parse("1.3.2026", {})).toThrow(/like 2026-03-01/);

    const datetime = fieldType("datetime");
    expect(datetime.parse("2026-03-01T10:00:00+02:00", {})).toBe("2026-03-01T08:00:00.000Z");
    expect(() => datetime.parse("soon", {})).toThrow(/ISO 8601/);
    expect(() => datetime.parse("20260301", {})).toThrow(/ISO 8601/);
  });

  test("email lowercases, phone keeps what was typed, url needs a scheme", () => {
    expect(fieldType("email").parse(" Jan.K@Example.COM ", {})).toBe("jan.k@example.com");
    expect(() => fieldType("email").parse("not an email", {})).toThrow(/email address/);

    expect(fieldType("phone").parse("  +48 600   700 800 ", {})).toBe("+48 600 700 800");
    expect(() => fieldType("phone").parse("call me", {})).toThrow(/phone number/);

    expect(fieldType("url").parse("https://example.com/path?q=1", {})).toBe(
      "https://example.com/path?q=1",
    );
    expect(() => fieldType("url").parse("example.com", {})).toThrow(/URL such as/);
    expect(() => fieldType("url").parse("ftp://example.com", {})).toThrow(/http/);
  });

  test("select matches a choice by value or label; multiselect dedupes and splits a CSV cell", () => {
    const select = fieldType("select");
    const options = select.parseOptions({
      options: ["new", { value: "in-contact", label: "In contact" }],
    });
    expect(options).toEqual({
      options: [
        { value: "new", label: "new" },
        { value: "in-contact", label: "In contact" },
      ],
    });
    expect(select.parse("new", options)).toBe("new");
    expect(select.parse("in contact", options)).toBe("in-contact");
    expect(() => select.parse("old", options)).toThrow(/one of new, in-contact/);
    expect(() => select.parseOptions({ options: [] })).toThrow(CrmError);
    expect(() => select.parseOptions({ options: ["a", "a"] })).toThrow(/twice/);
    expect(() => select.parseOptions({ options: [""] })).toThrow(/empty/);

    const multi = fieldType("multiselect");
    const choices = multi.parseOptions({ options: ["a", "b", "c"] });
    expect(multi.parse(["a", "c", "a"], choices)).toEqual(["a", "c"]);
    expect(multi.parse("b; c", choices)).toEqual(["b", "c"]);
    expect(() => multi.parse(["a", "z"], choices)).toThrow(FieldValueError);
  });

  test("relation checks the shape only and knows its arity", () => {
    const relation = fieldType("relation");
    expect(relation.parseOptions({ target: "mdl_x" })).toEqual({
      target: "mdl_x",
      multiple: false,
    });
    expect(() => relation.parseOptions({})).toThrow(/options\.target/);
    expect(relation.parse("rec_1", { target: "mdl_x", multiple: false })).toBe("rec_1");
    expect(
      relation.parse(["rec_1", "rec_2", "rec_1"], { target: "mdl_x", multiple: true }),
    ).toEqual(["rec_1", "rec_2"]);
    expect(() => relation.parse(["rec_1", "rec_2"], { target: "mdl_x", multiple: false })).toThrow(
      /one record only/,
    );
    expect(() => relation.parse(42, { target: "mdl_x" })).toThrow(/record id/);
  });

  test("a team member is an id or an email, checked against the team by the engine; one may be the owner", () => {
    const user = fieldType("user");
    expect(user.index).toBe("text");
    expect(user.uniqueable).toBe(false);
    expect(user.parseOptions({})).toEqual({});
    expect(user.parseOptions({ owner: true })).toEqual({ owner: true });
    expect(user.parseOptions({ owner: false })).toEqual({});
    expect(() => user.parseOptions({ owner: "yes" })).toThrow(/options\.owner/);
    expect(user.parse(" usr_anna ", {})).toBe("usr_anna");
    expect(user.parse("Anna@X.pl", {})).toBe("Anna@X.pl");
    expect(() => user.parse("", {})).toThrow(/team member/);
    expect(() => user.parse(42, {})).toThrow(/team member/);
    expect(describeFieldTypes().find((entry) => entry.type === "user")).toMatchObject({
      label: "Team member",
      options: "member",
      unique: false,
      indexed: true,
    });
  });
});
