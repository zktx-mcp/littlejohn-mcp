import { createWalletOwnerApplication } from "../wallet/application.js";
import { createChainOwnerApplication } from "../chain/application.js";
import { createInterfaceOwnerApplication } from "../interfaces/application.js";
import { createEthereumMarketHistoryArchive } from "../stock-token-trade-history/index.js";
import { LocalRuntime } from "./composition.js";
import { runBackend } from "./backend.js";
import { productionRuntimeLocationSource } from "./runtime-location.js";

void runBackend({ host: {
  on: (event, listener) => { process.on(event, listener); },
  removeListener: (event, listener) => { process.removeListener(event, listener); },
}, createRuntime: onShutdownRequested => LocalRuntime.create({
  location: productionRuntimeLocationSource,
  environment: process.env,
  walletApplicationFactory: createWalletOwnerApplication,
  chainApplicationFactory: createChainOwnerApplication,
  ethereumHistoryArchiveFactory: clock => createEthereumMarketHistoryArchive({ clock }),
  interfaceApplicationFactory: createInterfaceOwnerApplication,
  onShutdownRequested,
}) }).then(code => process.exit(code), () => process.exit(1));
