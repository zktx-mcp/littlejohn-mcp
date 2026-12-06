import { isAbsolute, resolve } from "node:path";

import { productionRuntimeEndpoint, RuntimeEndpoint } from "./http-boundary.js";
import { resolveApplicationDataDirectory } from "./paths.js";

// A runtime location pairs the endpoint that elects one owner with the data
// directory that owner serves. The production pair is created only here.
export interface RuntimeLocation {
  readonly endpoint: RuntimeEndpoint;
  readonly dataDirectory: string;
}

export type ProductionRuntimeLocationSource = Readonly<{ kind: "production" }>;
export type ExplicitRuntimeLocationSource = Readonly<{ kind: "explicit"; location: RuntimeLocation }>;
export type RuntimeLocationSource = ProductionRuntimeLocationSource | ExplicitRuntimeLocationSource;

export const productionRuntimeLocationSource: ProductionRuntimeLocationSource = Object.freeze({ kind: "production" });

export const createRuntimeLocation = (input: RuntimeLocation): RuntimeLocation => {
  if (!RuntimeEndpoint.isAdmitted(input.endpoint)) throw new TypeError("A runtime location requires an admitted runtime endpoint.");
  const directory = input.dataDirectory;
  if (typeof directory !== "string" || directory.length === 0 || !isAbsolute(directory) || resolve(directory) !== directory) {
    throw new TypeError("A runtime location requires an absolute normalized data directory.");
  }
  return Object.freeze({ endpoint: input.endpoint, dataDirectory: directory });
};

export const locateRuntime = (
  source: RuntimeLocationSource,
  environment: Readonly<Record<string, string | undefined>>,
): RuntimeLocation => {
  if (source.kind === "production") {
    return createRuntimeLocation({ endpoint: productionRuntimeEndpoint, dataDirectory: resolveApplicationDataDirectory(environment) });
  }
  if (source.kind === "explicit") return createRuntimeLocation(source.location);
  throw new TypeError("The runtime location source is invalid.");
};
