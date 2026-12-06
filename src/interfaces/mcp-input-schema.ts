import type { Tool } from "@modelcontextprotocol/sdk/types.js";

import {
  canonicalJsonStringify,
  captureCanonicalJson,
  compareCodePointSequences,
  type CanonicalJson,
} from "../core/index.js";

type JsonRecord = Readonly<Record<string, CanonicalJson>>;

const record = (value: CanonicalJson | undefined): JsonRecord | undefined =>
  typeof value === "object" && value !== null && !Array.isArray(value)
    ? value
    : undefined;

const stringArray = (value: CanonicalJson | undefined): readonly string[] | undefined =>
  Array.isArray(value) && value.every((entry) => typeof entry === "string")
    ? value
    : undefined;

const sameValue = (left: CanonicalJson, right: CanonicalJson): boolean =>
  canonicalJsonStringify(left) === canonicalJsonStringify(right);

const sortedNames = (values: Iterable<string>): readonly string[] =>
  [...values].sort(compareCodePointSequences);

const uniqueSchemas = (schemas: readonly CanonicalJson[]): readonly CanonicalJson[] => {
  const unique = new Map<string, CanonicalJson>();
  for (const schema of schemas) unique.set(canonicalJsonStringify(schema), schema);
  return [...unique.entries()]
    .sort(([left], [right]) => compareCodePointSequences(left, right))
    .map(([, schema]) => schema);
};

interface ClosedObjectBranch {
  readonly properties: JsonRecord;
  readonly required: ReadonlySet<string>;
}

const closedObjectBranch = (value: CanonicalJson): ClosedObjectBranch | undefined => {
  const source = record(value);
  if (source === undefined) return undefined;
  const keys = Object.keys(source);
  if (keys.some((key) => !["type", "properties", "required", "additionalProperties"].includes(key))) {
    return undefined;
  }
  if (source["type"] !== "object" || source["additionalProperties"] !== false) return undefined;
  const properties = record(source["properties"]);
  const required = source["required"] === undefined ? [] : stringArray(source["required"]);
  if (
    properties === undefined ||
    required === undefined ||
    new Set(required).size !== required.length ||
    required.some((name) => properties[name] === undefined)
  ) return undefined;
  return Object.freeze({ properties, required: new Set(required) });
};

const mergedProperty = (variants: readonly CanonicalJson[]): CanonicalJson => {
  const unique = uniqueSchemas(variants);
  if (unique.length === 1) return unique[0] as CanonicalJson;
  const records = variants.map(record);
  if (records.every((value) =>
    value !== undefined && ["string", "number", "boolean"].includes(typeof value["const"]))) {
    const withoutConst = (records as readonly JsonRecord[]).map((value) => Object.fromEntries(
      Object.entries(value).filter(([key]) => key !== "const"),
    ));
    if (withoutConst.every((value) => sameValue(value, withoutConst[0] as CanonicalJson))) {
      const values: CanonicalJson[] = [];
      for (const value of records as readonly JsonRecord[]) {
        const constant = value["const"] as CanonicalJson;
        if (!values.some((existing) => sameValue(existing, constant))) values.push(constant);
      }
      return captureCanonicalJson({ ...withoutConst[0], enum: values });
    }
  }
  return captureCanonicalJson({ anyOf: unique });
};

const unionKeyword = (root: JsonRecord): "oneOf" | "anyOf" | undefined =>
  root["oneOf"] !== undefined ? "oneOf" : root["anyOf"] !== undefined ? "anyOf" : undefined;

/**
 * Publishes a top-level union of closed object branches as one closed object:
 * the root names every field with a schema that covers each branch's schema,
 * and each branch keeps its complete original fields and required names plus a
 * prohibition of fields that only other branches declare. The union keyword is
 * retained, so the accepted value set is unchanged.
 */
const factorClosedObjectUnion = (root: JsonRecord): JsonRecord => {
  const keyword = unionKeyword(root);
  if (keyword === undefined) return root;
  const variants = root[keyword];
  const permittedRootKeys = new Set(["$schema", "$id", "$defs", "title", "description", "type", keyword]);
  if (
    !Array.isArray(variants) || variants.length < 2 ||
    Object.keys(root).some((key) => !permittedRootKeys.has(key))
  ) throw new TypeError("MCP input schema union cannot be published as one object.");
  const branches = variants.map(closedObjectBranch);
  if (branches.some((branch) => branch === undefined)) {
    throw new TypeError("MCP input schema union branch is not a closed object.");
  }
  const closed = branches as readonly ClosedObjectBranch[];
  const propertyNames = sortedNames(new Set(closed.flatMap((branch) => Object.keys(branch.properties))));
  const commonRequired = sortedNames(propertyNames.filter((name) =>
    closed.every((branch) => branch.required.has(name)),
  ));
  const properties: Record<string, CanonicalJson> = Object.fromEntries(propertyNames.map((name) => [
    name,
    mergedProperty(closed.flatMap((branch) => {
      const schema = branch.properties[name];
      return schema === undefined ? [] : [schema];
    })),
  ]));
  const projectedBranches = closed.map((branch) => {
    const absent = propertyNames.filter((name) => branch.properties[name] === undefined);
    const forbidden = absent.length === 0
      ? undefined
      : absent.length === 1
        ? { properties: { [absent[0] as string]: properties[absent[0] as string] }, required: absent }
        : {
            anyOf: absent.map((name) => ({
              properties: { [name]: properties[name] },
              required: [name],
            })),
          };
    const required = sortedNames(branch.required);
    return captureCanonicalJson({
      properties: branch.properties,
      ...(required.length === 0 ? {} : { required }),
      ...(forbidden === undefined ? {} : { not: forbidden }),
    });
  });
  const retainedRoot = Object.fromEntries(
    Object.entries(root).filter(([key]) => key !== keyword && key !== "type"),
  );
  return captureCanonicalJson({
    ...retainedRoot,
    type: "object",
    properties,
    required: commonRequired,
    additionalProperties: false,
    [keyword]: projectedBranches,
  }) as JsonRecord;
};

/** The two published forms of one owning input schema. */
export interface McpInputSchemas {
  /** Published on every connection except the Codex input-schema adapter. */
  readonly standard: Tool["inputSchema"];
  /** Published only on an exact `codex-mcp-client` connection: the owning schema without union factoring. */
  readonly codex: Tool["inputSchema"];
}

/**
 * Derives both published forms of one owning parser's input JSON Schema. The
 * standard form always has a top-level `properties` object; the Codex form is
 * the owning schema itself. Neither form changes the accepted value set, and the
 * server always admits input through the unchanged owning parser.
 */
export const projectMcpInputSchema = (value: unknown): McpInputSchemas => {
  const captured = captureCanonicalJson(JSON.parse(JSON.stringify(value)) as unknown);
  const root = record(captured);
  if (root === undefined || (root["type"] !== undefined && root["type"] !== "object")) {
    throw new TypeError("MCP input schema must describe an object.");
  }
  const codex = captureCanonicalJson({ ...root, type: "object" });
  const standard = captureCanonicalJson({ ...factorClosedObjectUnion(root), type: "object" });
  if (record(record(standard)?.["properties"]) === undefined) {
    throw new TypeError("MCP input schema must publish top-level properties.");
  }
  return Object.freeze({
    standard: standard as Tool["inputSchema"],
    codex: codex as Tool["inputSchema"],
  });
};
