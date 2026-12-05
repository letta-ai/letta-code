import { describe, expect, test } from "bun:test";
import { parseChannelConfigSchema } from "@/channels/schema-config";

describe("parseChannelConfigSchema", () => {
  test("returns null for unknown field type", () => {
    expect(
      parseChannelConfigSchema({
        version: 1,
        fields: [{ type: "rainbow", key: "color", label: "Color" }],
      }),
    ).toBeNull();
  });

  test("returns null for invalid field key", () => {
    expect(
      parseChannelConfigSchema({
        version: 1,
        fields: [{ type: "text", key: "UPPER", label: "Upper" }],
      }),
    ).toBeNull();
    expect(
      parseChannelConfigSchema({
        version: 1,
        fields: [{ type: "text", key: "1starts_with_digit", label: "Bad" }],
      }),
    ).toBeNull();
  });

  test("returns null for duplicate keys", () => {
    expect(
      parseChannelConfigSchema({
        version: 1,
        fields: [
          { type: "text", key: "name", label: "Name 1" },
          { type: "text", key: "name", label: "Name 2" },
        ],
      }),
    ).toBeNull();
  });

  test("returns null for select with duplicate option values", () => {
    expect(
      parseChannelConfigSchema({
        version: 1,
        fields: [
          {
            type: "select",
            key: "mode",
            label: "Mode",
            options: [
              { value: "a", label: "A" },
              { value: "a", label: "A2" },
            ],
          },
        ],
      }),
    ).toBeNull();
  });

  test("returns null for select default not in options", () => {
    expect(
      parseChannelConfigSchema({
        version: 1,
        fields: [
          {
            type: "select",
            key: "mode",
            label: "Mode",
            options: [{ value: "a", label: "A" }],
            default: "b",
          },
        ],
      }),
    ).toBeNull();
  });
});

describe("parseChannelConfigSchema > number field", () => {
  test("rejects NaN / Infinity bounds", () => {
    expect(
      parseChannelConfigSchema({
        version: 1,
        fields: [
          {
            type: "number",
            key: "threshold",
            label: "Threshold",
            min: Number.NaN,
          },
        ],
      }),
    ).toBeNull();
    expect(
      parseChannelConfigSchema({
        version: 1,
        fields: [
          {
            type: "number",
            key: "threshold",
            label: "Threshold",
            max: Number.POSITIVE_INFINITY,
          },
        ],
      }),
    ).toBeNull();
  });

  test("rejects inverted min/max", () => {
    expect(
      parseChannelConfigSchema({
        version: 1,
        fields: [
          {
            type: "number",
            key: "threshold",
            label: "Threshold",
            min: 10,
            max: 5,
          },
        ],
      }),
    ).toBeNull();
  });

  test("rejects default outside declared bounds", () => {
    expect(
      parseChannelConfigSchema({
        version: 1,
        fields: [
          {
            type: "number",
            key: "threshold",
            label: "Threshold",
            min: 0,
            max: 1,
            default: 2,
          },
        ],
      }),
    ).toBeNull();
  });
});

describe("parseChannelConfigSchema > string-array field", () => {
  test("rejects mixed-type default", () => {
    expect(
      parseChannelConfigSchema({
        version: 1,
        fields: [
          {
            type: "string-array",
            key: "langs",
            label: "Languages",
            default: ["en", 2],
          },
        ],
      }),
    ).toBeNull();
  });
});

describe("parseChannelConfigSchema > key-value-map field", () => {
  test("rejects default whose values don't match valueType", () => {
    expect(
      parseChannelConfigSchema({
        version: 1,
        fields: [
          {
            type: "key-value-map",
            key: "tiers",
            label: "Tiers",
            valueType: "number",
            default: { abc: "one" },
          },
        ],
      }),
    ).toBeNull();
    expect(
      parseChannelConfigSchema({
        version: 1,
        fields: [
          {
            type: "key-value-map",
            key: "tiers",
            label: "Tiers",
            valueType: "string",
            default: { abc: 1 },
          },
        ],
      }),
    ).toBeNull();
  });
});
