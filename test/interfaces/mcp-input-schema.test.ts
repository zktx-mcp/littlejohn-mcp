import { Ajv2020 } from "ajv/dist/2020.js";
import { describe, expect, it } from "vitest";

import { projectMcpInputSchema } from "../../src/interfaces/mcp-input-schema.js";

type Schema = Readonly<Record<string, unknown>>;
const closed = (properties: Schema, required: readonly string[] = []): Schema =>
  ({ type: "object", properties, required, additionalProperties: false });
const branchesOf = (schema: Schema, keyword: "anyOf" | "oneOf"): readonly Schema[] => schema[keyword] as readonly Schema[];
const validator = (schema: Schema) => new Ajv2020({ strict: true }).compile(schema as object);

const chainId = { type: "string", pattern: "^eip155:[1-9][0-9]*$" };
const keyedUnion = (keyword: "anyOf" | "oneOf"): Schema => ({
  $schema: "https://json-schema.org/draft/2020-12/schema",
  [keyword]: [
    closed({ chainId, mode: { type: "string" }, symbol: { type: "string", minLength: 1 } }, ["mode", "symbol"]),
    closed({ chainId, mode: { type: "string" }, tokenAddress: { type: "string", pattern: "^0x[0-9a-f]{40}$" } }, ["mode", "tokenAddress"]),
    closed({ chainId, mode: { type: "string" }, native: { const: true } }, ["mode", "native"]),
  ],
});

describe("projectMcpInputSchema", () => {
  it("publishes a union without a discriminator as one closed object that keeps its keyword", () => {
    const { standard } = projectMcpInputSchema(keyedUnion("anyOf")) as unknown as { standard: Schema };
    expect(standard["type"]).toBe("object");
    expect(standard["additionalProperties"]).toBe(false);
    expect(Object.keys(standard["properties"] as Schema).sort()).toEqual(["chainId", "mode", "native", "symbol", "tokenAddress"]);
    expect(standard["required"]).toEqual(["mode"]);
    expect(branchesOf(standard, "anyOf")).toHaveLength(3);
    expect(standard).not.toHaveProperty("oneOf");
  });

  it("keeps every original field schema and required name in each published branch", () => {
    const { standard } = projectMcpInputSchema(keyedUnion("oneOf")) as unknown as { standard: Schema };
    const branches = branchesOf(standard, "oneOf");
    for (const [index, original] of branchesOf(keyedUnion("oneOf"), "oneOf").entries()) {
      expect(branches[index]?.["properties"]).toEqual(original["properties"]);
      expect(branches[index]?.["required"]).toEqual([...(original["required"] as string[])].sort());
    }
    // A branch with no required list is still a closed object with no required names.
    const optionalOnly = projectMcpInputSchema({ anyOf: [
      { type: "object", properties: { a: { type: "string" } }, additionalProperties: false },
      closed({ b: { type: "string" } }, ["b"]),
    ] }) as unknown as { standard: Schema };
    expect(branchesOf(optionalOnly.standard, "anyOf")[0]).not.toHaveProperty("required");
  });

  it("forbids fields that only another branch declares", () => {
    // anyOf, because a oneOf would also reject a value matching two branches without the guard.
    const { standard } = projectMcpInputSchema(keyedUnion("anyOf")) as unknown as { standard: Schema };
    const validate = validator(standard);
    expect(validate({ mode: "m", symbol: "AAPL" })).toBe(true);
    expect(validate({ mode: "m", native: true, chainId: "eip155:1" })).toBe(true);
    expect(validate({ mode: "m", symbol: "AAPL", native: true })).toBe(false);
    expect(validate({ mode: "m" })).toBe(false);
    expect(validate({ symbol: "AAPL" })).toBe(false);
    expect(validate({ mode: "m", symbol: "AAPL", extra: 1 })).toBe(false);
  });

  it("retains anyOf for overlapping branches so a value matching both stays accepted", () => {
    const overlapping = (keyword: "anyOf" | "oneOf"): Schema => ({ [keyword]: [
      closed({ n: { type: "string", pattern: "^a" } }, ["n"]),
      closed({ n: { type: "string", pattern: "a$" } }, ["n"]),
    ] });
    const anyOf = projectMcpInputSchema(overlapping("anyOf")) as unknown as { standard: Schema };
    const oneOf = projectMcpInputSchema(overlapping("oneOf")) as unknown as { standard: Schema };
    expect(validator(anyOf.standard)({ n: "aa" })).toBe(true);
    expect(validator(oneOf.standard)({ n: "aa" })).toBe(false);
    expect(validator(anyOf.standard)({ n: "ba" })).toBe(true);
    expect(validator(anyOf.standard)({ n: "bb" })).toBe(false);
  });

  it("merges constant field schemas into an enum only when every other keyword is equal", () => {
    const merged = projectMcpInputSchema({ oneOf: [
      closed({ kind: { type: "string", const: "x" } }, ["kind"]),
      closed({ kind: { type: "string", const: "y" }, extra: { type: "number" } }, ["kind", "extra"]),
    ] }) as unknown as { standard: Schema };
    expect((merged.standard["properties"] as Schema)["kind"]).toEqual({ type: "string", enum: ["x", "y"] });

    const distinct = projectMcpInputSchema({ oneOf: [
      closed({ kind: { type: "string", const: "x" } }, ["kind"]),
      closed({ kind: { type: "string", const: "y", minLength: 1 } }, ["kind"]),
    ] }) as unknown as { standard: Schema };
    expect((distinct.standard["properties"] as Schema)["kind"]).toEqual({ anyOf: expect.arrayContaining([
      { type: "string", const: "x" }, { type: "string", const: "y", minLength: 1 },
    ]) });
  });

  it("publishes the owning schema unchanged for the Codex adapter and equal forms for a plain object", () => {
    const union = keyedUnion("anyOf");
    const pair = projectMcpInputSchema(union);
    expect(pair.codex).toEqual({ ...union, type: "object" });
    expect(pair.codex).not.toHaveProperty("properties");

    const plain = { $id: "urn:example", type: "object", properties: { a: { type: "string" } }, additionalProperties: false };
    const plainPair = projectMcpInputSchema(plain);
    expect(plainPair.standard).toEqual(plain);
    expect(plainPair.codex).toEqual(plain);
  });

  // Each case expects its own guard's message, so a later generic TypeError cannot satisfy it.
  const branches = keyedUnion("anyOf")["anyOf"] as readonly Schema[];
  it.each([
    { guard: "open branch", value: { anyOf: [{ ...branches[0], additionalProperties: true }, branches[1]] },
      message: "MCP input schema union branch is not a closed object." },
    { guard: "root keyword", value: { anyOf: branches, minProperties: 1 },
      message: "MCP input schema union cannot be published as one object." },
    { guard: "branch count", value: { anyOf: [branches[0]] },
      message: "MCP input schema union cannot be published as one object." },
    { guard: "non-object root value", value: [closed({ a: { type: "string" } })],
      message: "MCP input schema must describe an object." },
    { guard: "non-object root type", value: { type: "array", anyOf: branches },
      message: "MCP input schema must describe an object." },
    { guard: "top-level properties", value: { type: "object" },
      message: "MCP input schema must publish top-level properties." },
  ])("refuses a schema that fails the $guard guard", ({ value, message }) => {
    expect(() => projectMcpInputSchema(value)).toThrow(new TypeError(message));
  });

  it("accepts the publishable union used by the refusal cases", () => {
    expect(() => projectMcpInputSchema(keyedUnion("anyOf"))).not.toThrow();
  });
});
