import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { afterEach, describe, expect, it } from "vitest";

import { getInvalidRpcConfigurationError } from "../../src/runtime/configuration.js";
import { RuntimeClient } from "../../src/runtime/client.js";
import { LocalRuntime } from "../../src/runtime/composition.js";
import { productionRuntimeEndpoint, RuntimeEndpoint } from "../../src/runtime/http-boundary.js";
import { runRuntimeManagement } from "../../src/runtime/management-client.js";
import { createRuntimeLocation, locateRuntime, productionRuntimeLocationSource } from "../../src/runtime/runtime-location.js";

const cleanup: (() => Promise<unknown>)[] = [];
afterEach(async () => { for (const close of cleanup.splice(0).reverse()) await close(); });
const temporaryDirectory = async (): Promise<string> => {
  const directory = await mkdtemp(join(tmpdir(), "littlejohn-location-"));
  cleanup.push(() => rm(directory, { recursive: true, force: true }));
  return directory;
};

describe("runtime location", () => {
  it("defines the production endpoint as the loopback origin on port 46630", () => {
    expect({ ...productionRuntimeEndpoint }).toEqual({
      host: "127.0.0.1", port: 46630, origin: "http://127.0.0.1:46630", hostHeader: "127.0.0.1:46630",
    });
    expect(Object.isFrozen(productionRuntimeEndpoint)).toBe(true);
  });

  it.each([0, 65536, 1.5, Number.NaN, "46630" as unknown as number])("refuses the endpoint port %s", port => {
    expect(() => RuntimeEndpoint.loopback(port)).toThrow(new TypeError("A runtime endpoint port must be an integer from 1 to 65535."));
  });

  it("admits only endpoints created by the endpoint owner", async () => {
    const dataDirectory = await temporaryDirectory();
    const copy = { ...RuntimeEndpoint.loopback(46631) } as unknown as RuntimeEndpoint;
    expect(() => createRuntimeLocation({ endpoint: copy, dataDirectory }))
      .toThrow(new TypeError("A runtime location requires an admitted runtime endpoint."));
    // The explicit source is admitted again where it is used.
    expect(() => locateRuntime({ kind: "explicit", location: { endpoint: copy, dataDirectory } }, {}))
      .toThrow(new TypeError("A runtime location requires an admitted runtime endpoint."));
    expect(createRuntimeLocation({ endpoint: RuntimeEndpoint.loopback(46631), dataDirectory }).dataDirectory).toBe(dataDirectory);
  });

  it.each(["", "relative/data", "/tmp/littlejohn/../data", "/tmp/littlejohn/"])("refuses the data directory %j", dataDirectory => {
    expect(() => createRuntimeLocation({ endpoint: RuntimeEndpoint.loopback(46631), dataDirectory }))
      .toThrow(new TypeError("A runtime location requires an absolute normalized data directory."));
  });

  it("pairs the production endpoint with the configured data directory only in the production source", async () => {
    const dataDirectory = await temporaryDirectory();
    const located = locateRuntime(productionRuntimeLocationSource, { LITTLEJOHN_MCP_DATA_DIR: dataDirectory });
    expect(located.endpoint).toBe(productionRuntimeEndpoint);
    expect(located.dataDirectory).toBe(dataDirectory);
    const explicit = createRuntimeLocation({ endpoint: RuntimeEndpoint.loopback(46631), dataDirectory });
    // An explicit location ignores the environment's data directory.
    expect(locateRuntime({ kind: "explicit", location: explicit }, { LITTLEJOHN_MCP_DATA_DIR: join(dataDirectory, "other") }))
      .toEqual(explicit);
  });

  it("reports an invalid RPC configuration before an invalid data directory at every runtime entry", async () => {
    const environment = { LITTLEJOHN_MCP_RPC_URL: "http://insecure.example/", LITTLEJOHN_MCP_DATA_DIR: "" };
    const invalidRpc = (error: unknown) => getInvalidRpcConfigurationError(error) !== undefined;
    const outcomes = await Promise.allSettled([
      RuntimeClient.create({ location: productionRuntimeLocationSource, environment }),
      LocalRuntime.create({ location: productionRuntimeLocationSource, environment }),
      runRuntimeManagement({ kind: "status", json: true }, { location: productionRuntimeLocationSource, environment }),
    ]);
    expect(outcomes.map(outcome => outcome.status === "rejected" && invalidRpc(outcome.reason))).toEqual([true, true, true]);
    // The data-directory failure is reached once the configuration is valid.
    await expect(RuntimeClient.create({ location: productionRuntimeLocationSource, environment: { LITTLEJOHN_MCP_DATA_DIR: "" } }))
      .rejects.toThrow(new TypeError("LITTLEJOHN_MCP_DATA_DIR cannot be empty."));
  });

  it("refuses a backend spawn paired with the production location and requires one for an explicit location", async () => {
    const spawnBackend = (): never => { throw new Error("No backend is started."); };
    await expect(RuntimeClient.create({ location: productionRuntimeLocationSource,
      environment: { LITTLEJOHN_MCP_DATA_DIR: await temporaryDirectory() }, spawnBackend } as unknown as Parameters<typeof RuntimeClient.create>[0]))
      .rejects.toThrow(new TypeError("The production runtime location uses the production backend."));
    const location = { kind: "explicit" as const,
      location: createRuntimeLocation({ endpoint: RuntimeEndpoint.loopback(46631), dataDirectory: await temporaryDirectory() }) };
    await expect(RuntimeClient.create({ location, environment: {} } as unknown as Parameters<typeof RuntimeClient.create>[0]))
      .rejects.toThrow(new TypeError("An explicit runtime location requires its backend spawn."));
  });
});
