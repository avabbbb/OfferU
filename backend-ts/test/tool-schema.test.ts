import { describe, expect, it } from "vitest";
import { validateArgs, type JsonSchema } from "@offeru/core";

const schema: JsonSchema = {
  type: "object",
  additionalProperties: false,
  properties: {
    doc_id: { type: "integer" },
    ratio: { type: "number" },
    name: { type: "string" },
    ids: { type: "array", items: { type: "integer" } },
    nested: {
      type: "object",
      additionalProperties: false,
      properties: { job_id: { type: "integer" } },
    },
    nullable_id: { anyOf: [{ type: "integer" }, { type: "null" }] },
    ref_id: { $ref: "#/$defs/Id" },
  },
  required: ["doc_id"],
  $defs: { Id: { type: "integer" } },
};

describe("validateArgs numeric coercion", () => {
  it("coerces numeric strings only on integer / number fields", () => {
    const out = validateArgs(schema, {
      doc_id: "23",
      ratio: "0.5",
      name: "23",
      ids: ["1", "2"],
      nested: { job_id: "7" },
      nullable_id: "9",
      ref_id: "11",
    });
    expect(out).toEqual({
      doc_id: 23,
      ratio: 0.5,
      name: "23",
      ids: [1, 2],
      nested: { job_id: 7 },
      nullable_id: 9,
      ref_id: 11,
    });
  });

  it("keeps nullable integer null", () => {
    expect(validateArgs(schema, { doc_id: 1, nullable_id: null })).toMatchObject({ nullable_id: null });
  });

  it("still rejects non-numeric strings and fractional integers", () => {
    expect(() => validateArgs(schema, { doc_id: "abc" })).toThrow(/要是整数/);
    expect(() => validateArgs(schema, { doc_id: "2.5" })).toThrow(/要是整数/);
  });

  it("does not coerce strings in string fields or mixed string|integer unions", () => {
    const mixed: JsonSchema = {
      type: "object",
      properties: { value: { anyOf: [{ type: "string" }, { type: "integer" }] } },
    };
    expect(validateArgs(mixed, { value: "23" })).toEqual({ value: "23" });
  });
});
