# Little John MCP

Explore tokens, prices, charts, contracts, and balances on Robinhood Chain and
Ethereum Mainnet from your AI app. Little John MCP runs on your computer.
Public data reads do not require a connected wallet.

[Install](#install) · [Connect your app](#connect-your-app) ·
[Try a feature](#try-a-feature) · [Connect a wallet](#connect-a-wallet-optional) ·
[Troubleshooting](#troubleshooting)

## Install

You need **Node.js 22.13.0 or newer** and npm, as specified in
[package.json](https://github.com/zktx-mcp/littlejohn-mcp/blob/main/package.json).
If needed, install Node.js with npm from the
[official download page](https://nodejs.org/en/download).

Open Terminal on macOS/Linux or PowerShell on Windows and run:

```sh
npm i -g @zktx.io/littlejohn-mcp
```

Check the installed version with `npm ls -g --depth=0 @zktx.io/littlejohn-mcp`
and its commands with `littlejohn-mcp --help`. When reading this guide on
GitHub, select the release tag for your installed version to see its features
and settings.

## Connect your app

Choose the app you use: **[Claude Desktop](#claude-desktop)** ·
**[Codex](#codex)** · **[Antigravity](#antigravity)**.

Install once and register that same installation in each app. On the same
computer and operating-system account, compatible connections can run at the
same time and share the wallet connection and saved Little John MCP records.
Use the same installation, profile and RPC settings in each app and CLI that
shares the backend. The examples use the defaults. Robinhood Chain uses a public
RPC by default. To configure your own HTTPS endpoint, set `LITTLEJOHN_MCP_RPC_URL`
in the server environment.
Disconnecting a wallet or changing the selected account in one app affects new
requests in the others.

Open the relevant settings file yourself and add the entry below. Preserve
other settings and update an existing `littlejohn-mcp` entry instead of creating
a duplicate. `~` means your home directory.

### Claude Desktop

#### Install from a file

Claude Desktop installs local extensions from `.mcpb` files. Little John MCP
currently has no `.mcpb` installer. Use the
[npm setup below](#configure-the-npm-installation) to connect Little John MCP.

To install a supplied `.mcpb` file in Claude Desktop:

1. Open **Settings → Desktop app** and select **Manage** next to **Extensions**.
   Older versions put **Extensions** directly under **Settings**.
2. Open **Advanced settings**, choose **Install Extension…**, and select the
   `.mcpb` file. Follow the installation prompts.
3. Check that the extension appears under **Connectors** in a Claude Desktop
   chat. [Claude's custom extension setup guide](https://support.claude.com/en/articles/10949351-getting-started-with-local-mcp-servers-on-claude-desktop)

#### Configure the npm installation

1. Open **Settings → Developer → Edit Config**. The file is
   `~/Library/Application Support/Claude/claude_desktop_config.json` on macOS,
   or `%APPDATA%\Claude\claude_desktop_config.json` on Windows.
2. Add `littlejohn-mcp` inside `mcpServers`. If the file is empty, paste this
   complete JSON:

```json
{
  "mcpServers": {
    "littlejohn-mcp": {
      "command": "littlejohn-mcp",
      "args": []
    }
  }
}
```

3. Save, fully quit Claude Desktop, and reopen it. Check the connection in
   **Settings → Developer**.

References: [MCP's manual Claude Desktop setup guide](https://modelcontextprotocol.io/docs/develop/connect-local-servers)
for the file location, JSON and restart steps; [Claude Help Center](https://support.claude.com/en/articles/10949351-getting-started-with-local-mcp-servers-on-claude-desktop)
for checking connection status and logs in Developer settings.

### Codex

1. Open `~/.codex/config.toml` in a text editor.
2. Add or update this section:

```toml
[mcp_servers.littlejohn-mcp]
command = "littlejohn-mcp"
args = []
```

3. Save, enable the connection if disabled, and refresh MCP connections or
   restart Codex. Check that `littlejohn-mcp` appears as connected.

Reference: [OpenAI's config.toml setup guide](https://learn.chatgpt.com/docs/extend/mcp#configure-with-configtoml)
for the configuration file and local server `command` and `args` fields.

### Antigravity

1. Open `~/.gemini/config/mcp_config.json` in a text editor. In Antigravity IDE,
   **MCP Servers → Manage MCP Servers → View raw config** opens this file.
2. Add `littlejohn-mcp` inside `mcpServers`. If the file is empty, paste this
   complete JSON:

```json
{
  "mcpServers": {
    "littlejohn-mcp": {
      "command": "littlejohn-mcp",
      "args": []
    }
  }
}
```

3. Save and open the server list: **Settings → Customizations → Installed MCP
   Servers** in the Antigravity App, or **MCP Servers → Manage MCP Servers** in
   Antigravity IDE. Enable the connection if disabled and refresh or restart.
   Check that `littlejohn-mcp` and its tools are listed.

Antigravity card display and direct card controls have not been verified.
Connections without MCP Apps support receive text and structured data instead.

Reference: [Google's MCP setup guide](https://antigravity.google/docs/mcp)
covers the App and IDE menus, global configuration file and `mcpServers` JSON
format. The two surfaces have different settings menus.

## Try a feature

Open a chat in your connected app and choose a request below. Replace text in
square brackets with your token symbol or public address. These are chat
requests, not terminal commands. None requires wallet connection, signing, or a
transaction.

Little John uses Robinhood Chain unless you name a network. “What is the price
of ether?” asks about ETH on Robinhood Chain. “On Ethereum Mainnet, show this
transaction” selects Ethereum for that lookup. To read native ETH prices, ask
“On Ethereum Mainnet, show the ETH pool price in USDC.” The result identifies
the Uniswap v4 pool and the observed block. Ethereum price and chart requests
use your [configured Ethereum RPC](#ethereum-mainnet).

| I want to… | Type in the chat | What to expect |
| --- | --- | --- |
| See a token's price | Use Little John MCP to show current pool prices for [symbol] on Robinhood Chain. | Available Stock Token/USDG pool prices and their observation time. |
| See a chart | Use Little John MCP to show a one-month trade-history chart for [symbol] on Robinhood Chain. | A chart in an app with card support, or trade-history data in a text-only connection. Missing data remains marked. |
| See the ETH/USDC chart | Show the last day of ETH/USDC trades on Ethereum Mainnet. | Candles for the registered Uniswap v4 pool and the period covered by the archive. |
| See account balances | Use Little John MCP to show account balances for [account address]. | The native coin balance and tokens selected for display. |
| Check one token balance | Use Little John MCP to read the balance of token [token contract address] held by [account address] at the latest block. | That token's balance at the observed block, independent of display selections. |
| Find a token's symbol or address | Use Little John MCP to list the current official Stock Tokens on Robinhood Chain. | The returned token catalog with symbols and contract addresses. |
| Inspect an address | Use Little John MCP to inspect [address] on Robinhood Chain at the latest block. | Whether contract code was observed and any available contract analysis, with its limits. |

For a token balance, use the token's **contract address** from the catalog and
the **account address** holding it. An address with no saved token selections
can have an empty token list even when it holds tokens; use the specific-token
request to check. An unavailable read is not a zero balance.

Read the time and limitations shown with each result. `Stale` means the data
was out of date when checked; `Partial` means some requested data is missing.
Missing chart intervals do not automatically mean no trades occurred. Pool
prices use the pool’s quote currency (USDG on Robinhood, USDC for ETH on
Ethereum). A spot price does not guarantee the price of a trade. An official listing does not prove safety or ownership of
underlying shares, and reading an address does not prove you control it.

## Connect a wallet (optional)

Use an app with working MCP App cards and direct controls for these steps.
Never paste a private key or seed phrase into a chat or settings file.

1. Ask: **“Use Little John MCP to show my current wallet connection.”** If it is
   already connected through another app, use that shared connection.
2. If disconnected, ask: **“Open a Little John MCP wallet connection card.”**
   The card starts pairing and displays a QR code. Open **Requested permissions**
   to see the connection scope.
3. Scan the QR code with your wallet's WalletConnect scanner and approve the
   connection in the wallet. Use **Cancel connection** to cancel the active
   attempt from the card.
4. To change the account for new requests, open the account-selection card.
   Choose an account if several appear, then click **Use this account**.
5. Ask: **“Use Little John MCP to show balances for my selected account.”**

Connecting does not approve transactions or signatures. The AI app's tool-call
permission is also separate from your direct confirmation and wallet approval.
If connection fails or expires, inspect the outcome and current connection
before starting another pairing.

**Verification limits:** exchange and data-signing workflows are implemented,
but real-wallet checks across apps are incomplete. Robinhood Wallet transaction
and pending-transaction replacement behavior has not been verified. The project
does not claim fully verified live transaction execution or on-chain results.
See [current support](https://github.com/zktx-mcp/littlejohn-mcp/blob/main/docs/PRODUCT_POLICY.md#current-support)
for the exact scope.

## Troubleshooting

| Problem | Next step |
| --- | --- |
| `node` or `npm` is not found, or installation fails | Check the npm error and your Node.js installation. The [official npm installation guide](https://docs.npmjs.com/downloading-and-installing-node-js-and-npm/) covers setup. Resolve installation errors before configuring an app. |
| The app cannot find `littlejohn-mcp` or `node` | Confirm `littlejohn-mcp --help` works in your terminal, then fully quit and reopen the app. If it still fails, inspect its MCP startup error and the app's setup guide above. |
| The server is missing or settings cannot be read | Save the correct file. Claude Desktop and Antigravity use JSON; Codex uses TOML. Check for duplicate entries, trailing commas in JSON, or Markdown fences pasted into the file. |
| `port_conflict` | Check that all apps use the same installation, version and data settings. Follow [stop or update](#stop-or-update) before switching versions. Do not delete wallet data to clear the error. |
| Tools work but no card appears | That connection may lack MCP Apps support. Text results alone do not establish card support. |

To check an actual data request, ask:

> Use Little John MCP to show the current Robinhood Chain status.

A successful result identifies the chain and latest observed block. If it fails,
use the reported error to investigate; a connected server indicator alone does
not establish data availability. Running `littlejohn-mcp` without arguments in
a terminal does not open a webpage; the app normally starts that process.

## Advanced use

### Ethereum Mainnet

To enable Ethereum alongside Robinhood Chain, set `LITTLEJOHN_MCP_ETHEREUM_RPC_URL`
to your Ethereum Mainnet HTTPS endpoint in each app's server environment. For
terminal use, set it in the shell that launches `littlejohn-mcp`. If the
backend is running, [stop it with its current settings](#stop-or-update)
before switching configurations. Check the Ethereum connection with
`littlejohn-mcp read chain-status --chain eip155:1`.
With `littlejohn-mcp wallet connect --chain eip155:1`, the balance lookup
after connection uses Ethereum. The wallet decides which networks to grant.
Use `littlejohn-mcp market assets --chain eip155:1` to list the selected Ethereum
market assets and `littlejohn-mcp market pool-prices --native --chain eip155:1` to
read the price. Retained Ethereum accounts initially show USDC and WETH along
with native ETH and keep your saved token choices. For the native ETH/USDC chart,
use `littlejohn-mcp market trade-history --native --chain eip155:1 --period 1 --unit day`.
Little John reads published candles from [the Ethereum token index](https://github.com/zktx-mcp/ethereum-token-index/releases/tag/market-data-catalog)
or [the Robinhood token index](https://github.com/zktx-mcp/robinhood-token-index/releases/tag/market-data-catalog)
according to the selected market.

### Transactions

On Robinhood Chain, exchange reviews use the registered USDG/Stock Token pools.
On Ethereum Mainnet, reviews cover native ETH/USDC. To enable them, set
`LITTLEJOHN_MCP_ETHEREUM_SWAP_TRACE=flatCallTracer` alongside
`LITTLEJOHN_MCP_ETHEREUM_RPC_URL` in every client sharing the backend. Verify that
the same endpoint returns complete `debug_traceTransaction` results using
`flatCallTracer` with `includePrecompiles: true`. Keep the swap option unset if
the RPC returns `Method not found` or omits required trace data. Ethereum reads
and charts remain available with an ordinary Ethereum RPC. Receipt verification
sends the included transaction hash to the configured endpoint. Your provider's
trace fees and access limits apply.

Ask an app with direct card controls to create an exchange decision. Specify the
token, pool, amount, quantity limits, fee caps and deadline; missing essential
choices must be supplied before proceeding. You can stop after opening the
review card. To proceed, select **Request wallet approval**, then approve in
your wallet. Each token or router allowance is a separate decision; completing
one does not send the swap. Token quantities are not quantities of underlying
shares.

Use the hash returned by the wallet to look up execution and compare the
observed effects with the request. On Ethereum Mainnet, replace `HASH` with
the transaction hash and `ADDRESS` with the sender's address.

```sh
littlejohn-mcp activity inspect HASH --address ADDRESS --chain eip155:1
littlejohn-mcp activity get HASH --address ADDRESS --chain eip155:1
```

`inspect` checks the network and updates the local record. `get` and the
Activity card show the saved result. Review any coverage limits alongside the
amounts. A reverted transaction can still cost a network fee. Closing a card,
timing out, or stopping a wait does not cancel a request already delivered to the wallet.
Inspect uncertain outcomes before making another request. Little John MCP does
not automatically resend transactions or signatures.

### Data signatures

Personal messages and EIP-712 typed data use a separate signing decision. Read
the complete data, confirm directly, and approve in the wallet. Copy a verified
signature from its result panel while it is available: Little John MCP does not
save it for later retrieval. Closing the panel does not revoke the signature or
erase copies held elsewhere. Your app can observe data it receives, including
wallet pairing QR codes and signatures. Contract-account signature verification
is unavailable.

Signing data does not itself broadcast a transaction or perform an action in
another service. Exact signing formats and authority are defined in
[Transaction Policy](https://github.com/zktx-mcp/littlejohn-mcp/blob/main/docs/TRANSACTION_POLICY.md#data-signing).

### Terminal use

The CLI is an independent way to use the same local service. Run
`littlejohn-mcp --help` for its commands. Transaction and signing confirmations
require an interactive terminal; redirected input and command flags cannot
approve them. Terminal QR scanability remains subject to the
[documented verification limits](https://github.com/zktx-mcp/littlejohn-mcp/blob/main/docs/ARCHITECTURE.md#current-state).

### Stop or update

Closing an app leaves the shared background service running. To stop it, update
the package, or uninstall:

1. Disable the Little John MCP connections in every app and refresh them so
   they cannot restart the service during maintenance.
2. From the same installed version and data settings, run
   `littlejohn-mcp runtime stop --json`.
3. Confirm `released` before updating or removing its files. This stops the
   service for all apps without revoking the wallet session. Enable the
   connections again when maintenance is complete.

If the result is `shutdown_unconfirmed`, copy `target.ownerInstanceId` from the
JSON and run `littlejohn-mcp runtime status --shutdown <owner-instance-id> --json`
using the same profile. Preserve the data until release is confirmed. If the version is incompatible,
use the original installation to stop it. A missing listener alone does not
prove cleanup completed. Do not kill unrelated Node processes or delete wallet
data to clear a startup error. Further lifecycle and recovery rules are in
[Architecture](https://github.com/zktx-mcp/littlejohn-mcp/blob/main/docs/ARCHITECTURE.md#local-process-model).

If startup reports `runtime_state_reset_required`, the installed package
requires a fresh data folder. Stop the original backend and confirm release.
If you choose to discard the old profile, remove only its entire Little John
data folder and start again at the same path. This discards local history,
cards, display choices, and the local WalletConnect session. Connect the wallet
again when needed. Onchain assets and transactions remain on their network.

Saved history stays in the operating system's application-data directory. It is
not automatically deleted and can grow over time. Saved cards do not restore
consumed requests or approvals. Local activity history contains Little John MCP
records, not every transaction for an account.

## Documentation and licenses

Detailed rules are owned by
[Product Policy](https://github.com/zktx-mcp/littlejohn-mcp/blob/main/docs/PRODUCT_POLICY.md),
[Evidence Policy](https://github.com/zktx-mcp/littlejohn-mcp/blob/main/docs/EVIDENCE_POLICY.md),
[Numeric Policy](https://github.com/zktx-mcp/littlejohn-mcp/blob/main/docs/NUMERIC_POLICY.md),
[Transaction Policy](https://github.com/zktx-mcp/littlejohn-mcp/blob/main/docs/TRANSACTION_POLICY.md),
and [Architecture](https://github.com/zktx-mcp/littlejohn-mcp/blob/main/docs/ARCHITECTURE.md).

The Uniswap v4 integration, the difficulties found while building it and
suggestions for the Uniswap documentation are described in
[FEEDBACK.md](https://github.com/zktx-mcp/littlejohn-mcp/blob/main/FEEDBACK.md).

Source license: [MIT](https://github.com/zktx-mcp/littlejohn-mcp/blob/main/LICENSE).
Dependencies retain their separate terms, including the WalletConnect Community
License, in the distributed
[third-party notices](https://github.com/zktx-mcp/littlejohn-mcp/blob/main/THIRD_PARTY_NOTICES.txt)
and [licenses](https://github.com/zktx-mcp/littlejohn-mcp/tree/main/LICENSES).
