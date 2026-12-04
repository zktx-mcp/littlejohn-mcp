import { describe, expect, it } from "vitest";
import { captureCanonicalJson, getCapabilityDefinitionSnapshot, parseCapabilityInput } from "../../src/core/index.js";
import { parseMarketCliCommand, runMarketCliCommand } from "../../src/interfaces/market-cli.js";
import { poolPricesCapability, marketAssetsCapability } from "../../src/market-prices/contracts.js";
import { createPriceFixture, stock } from "../market-prices/fixture.js";
import { LocalOperationClient } from "../../src/interfaces/operation-client.js";
import { openTestOwnerSession } from "./owner-session-harness.js";

describe("price and catalog CLI bindings", () => {
  it("uses canonical selectors and rejects conflicting inputs", () => {
    expect(parseMarketCliCommand(["market", "pool-prices", "aapl"]).input).toEqual({ symbol: "AAPL" });
    expect(parseMarketCliCommand(["market", "pool-prices", "--token", stock]).input).toEqual({ tokenAddress: stock });
    for (const address of ["0xaF3D76f1834A1d425780943C99Ea8A608f8a93f9", `0x${stock.slice(2).toUpperCase()}`]) {
      expect(parseMarketCliCommand(["market", "pool-prices", "--token", address]).input).toEqual({ tokenAddress: stock });
      expect(() => parseCapabilityInput(poolPricesCapability, { tokenAddress: address })).toThrow();
    }
    for (const address of ["0xaf3D76f1834A1d425780943C99Ea8A608f8a93f9", stock.slice(0, -1)]) {
      expect(() => parseMarketCliCommand(["market", "pool-prices", "--token", address])).toThrow();
    }
    expect(getCapabilityDefinitionSnapshot(marketAssetsCapability).failureCodes).not.toContain("pool_candidate_response_too_large");
    expect(getCapabilityDefinitionSnapshot(poolPricesCapability).failureCodes).toContain("result_too_large");
    expect(parseMarketCliCommand(["market", "assets", "--json"]).input).toEqual({});
    for (const args of [["pool-prices"], ["pool-prices", "AAPL", "--token", stock], ["assets", "AAPL"], ["assets", "--json", "--json"]]) {
      expect(() => parseMarketCliCommand(["market", ...args])).toThrow();
    }
  });
  it.each(["pool-prices", "assets"])("delivers the canonical %s result and does not use snapshots", async (name) => {
    const fixture = createPriceFixture();
    const requests: unknown[] = [];
    const output: string[] = [];
    let client: LocalOperationClient | undefined;
    try {
      const definition = name === "assets" ? marketAssetsCapability : poolPricesCapability;
      const input = name === "assets" ? {} : { tokenAddress: stock };
      const result = await fixture.bindings.invoke(definition, input, { signal: new AbortController().signal });
      if (!result.ok) throw new Error(JSON.stringify(result));
      const runtime = { async dispatchRuntimeRequest(request: unknown) { requests.push(request); return { status: 200, body: captureCanonicalJson(result) }; } };
      client = new LocalOperationClient({ ownerSessions: { openOwnerSession: (signal) => openTestOwnerSession(runtime, signal) } });
      const command = parseMarketCliCommand(["market", name, ...(name === "assets" ? [] : ["--token", "0xaF3D76f1834A1d425780943C99Ea8A608f8a93f9"]), "--json"]);
      const exit = await runMarketCliCommand(client, command, { writeOutput: (text) => output.push(text), writeError: (text) => { throw new Error(text); } });
      expect(exit).toBe(0);
      expect(JSON.parse(output[0]!)).toEqual(result);
      expect(requests).toEqual([expect.objectContaining({ requestClass: "local_control", method: "POST",
        path: name === "assets" ? "/api/v1/internal/control/market-assets" : "/api/v1/internal/control/pool-price-queries",
        body: name === "assets" ? {} : { tokenAddress: stock } })]);
      if (name === "pool-prices") {
        const human = parseMarketCliCommand(["market", name, "--token", stock]);
        const lines: string[] = [];
        expect(await runMarketCliCommand(client, human, {writeOutput: text => lines.push(text), writeError: text => {throw new Error(text);}})).toBe(0);
        const summary = lines.join("");
        for (const term of ["USDG per Stock Token", "Candidate source: DEX Screener", "Price basis: Uniswap pool state on Robinhood Chain at block 100",
          "separate trade quote", "USD conversions are outside"]) expect(summary).toContain(term);
      }
    } finally { await client?.close(); await fixture.close(); }
  });
});
