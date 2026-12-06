import { createServer } from "node:net";
import { resolve } from "node:path";

import { RuntimeEndpoint } from "../../src/runtime/http-boundary.js";
import { createRuntimeLocation, type ExplicitRuntimeLocationSource } from "../../src/runtime/runtime-location.js";

// Reads one port the operating system assigns on the loopback address and
// releases it for the test owner. Another process can take the port before
// the owner binds it; that is an environment conflict, not a retry case.
export const allocateRuntimeEndpoint = async (): Promise<RuntimeEndpoint> => {
  const server = createServer();
  await new Promise<void>((resolveListen, reject) => {
    server.once("error", reject);
    server.listen(0, "127.0.0.1", () => resolveListen());
  });
  const address = server.address();
  await new Promise<void>((resolveClose, reject) => server.close(error => error === undefined ? resolveClose() : reject(error)));
  if (address === null || typeof address === "string") throw new TypeError("The loopback test port is unavailable.");
  return RuntimeEndpoint.loopback(address.port);
};

export const explicitRuntimeLocation = (endpoint: RuntimeEndpoint, dataDirectory: string): ExplicitRuntimeLocationSource =>
  Object.freeze({ kind: "explicit", location: createRuntimeLocation({ endpoint, dataDirectory: resolve(dataDirectory) }) });
