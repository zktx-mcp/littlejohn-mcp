import { officialAssetInterfaceErrorMappings } from "../registry/errors.js";
import { poolPricesErrorRegistry } from "./contracts.js";
import { poolPricesInterfaceErrorMappingDefinitions } from "./error-definitions.js";

export const poolPricesInterfaceErrorMappings = officialAssetInterfaceErrorMappings.extend(
  poolPricesErrorRegistry, poolPricesInterfaceErrorMappingDefinitions,
);
