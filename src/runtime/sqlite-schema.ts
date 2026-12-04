import { productDisplayName } from "../registry/client.js";
import { presentationCardLimits, cardKinds } from "../interfaces/mcp-app/card-contract.js";
import Database from "better-sqlite3";
import { receiptActivityLimits } from "../receipt-activity/limits.js";
import {maximumUint256} from "../evm/amounts.js";

import {operationIdByteLength, tokenDisplayTextLimits} from "../core/index.js";
import {walletConnectionStatusDefinitions} from "../wallet/connection-contract.js";
import {walletAuthorityRecoveryLimits} from "../wallet/authority-recovery.js";
import {
  tokenCatalogContractLimits,
} from "../token-catalog/contracts.js";
import {
  tokenCatalogInitiators,
  tokenCatalogOperationKinds,
} from "../token-catalog/state.js";
import {
  officialAssetStatusSchema,
  officialAssetSnapshotRevisionByteLength,
  officialAssetSourceDefinition,
} from "../registry/official-asset-contract.js";
import {
  runtimeConfigurationMacByteLength,
  runtimeIdentifierByteLength,
} from "./runtime-identity.js";
import { internalCanonicalJsonResponseLimitBytes } from "./http-limits.js";
import { walletConnectionFieldPresenceCheckSql } from "./wallet-connection-storage.js";
import {walletReviewRequestUtf8Bytes} from "../wallet/operation-contract.js";
import {
  presentationSnapshotLimits,
  presentationSnapshotMetadataLimits,
} from "./presentation-snapshot.js";
import {
  walletInitiators,
  walletNonterminalOperationStates,
  walletOperationKinds,
  walletOperationStates,
} from "../wallet/operation-state.js";

const sqlIdentifierPattern = /^[a-z][a-z0-9_]*$/u;
const base64UrlAlphabet = "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789-_";

export const persistedOperationJsonLimits = Object.freeze({
  walletBytes: 65_535,
  tokenSelectionBytes: 65_535,
} as const);

export const tokenInspectionPersistenceLimits = Object.freeze({
  resultBytes: 65_536,
  rows: 4_096,
  aggregateResultBytes: 67_108_864,
} as const);

for (const value of Object.values(persistedOperationJsonLimits)) {
  if (
    !Number.isSafeInteger(value) || value < 2 ||
    value > internalCanonicalJsonResponseLimitBytes
  ) throw new TypeError("Persisted operation JSON limit is invalid.");
}

const maximumTokenInspectionResultBytes =
  tokenInspectionPersistenceLimits.rows * tokenInspectionPersistenceLimits.resultBytes;
if (
  Object.values(tokenInspectionPersistenceLimits).some((value) => !Number.isSafeInteger(value)) ||
  !Number.isSafeInteger(maximumTokenInspectionResultBytes) ||
  tokenInspectionPersistenceLimits.resultBytes < 2 ||
  tokenInspectionPersistenceLimits.rows < 1 ||
  tokenInspectionPersistenceLimits.aggregateResultBytes < tokenInspectionPersistenceLimits.resultBytes ||
  tokenInspectionPersistenceLimits.aggregateResultBytes >= maximumTokenInspectionResultBytes
) throw new TypeError("Token inspection persistence limits are invalid.");

export const runtimeStateResetRequiredCode = "runtime_state_reset_required" as const;
export const runtimeStateResetRequiredMessage =
  `Local development state must be reset. Stop ${productDisplayName}, move the entire data directory aside or ` +
  "replace it with a new empty directory, and start again.";

export interface RuntimeStateResetRequiredError extends Error {
  readonly code: typeof runtimeStateResetRequiredCode;
}

const runtimeStateResetRequiredErrors = new WeakSet<object>();

class RuntimeStateResetRequiredSourceError extends Error implements RuntimeStateResetRequiredError {
  readonly code = runtimeStateResetRequiredCode;

  constructor() {
    super(runtimeStateResetRequiredMessage);
    this.name = "RuntimeStateResetRequiredError";
    runtimeStateResetRequiredErrors.add(this);
    Object.freeze(this);
  }
}

export const createRuntimeStateResetRequiredError = (): RuntimeStateResetRequiredError =>
  new RuntimeStateResetRequiredSourceError();

export const getRuntimeStateResetRequiredError = (
  error: unknown,
): RuntimeStateResetRequiredError | undefined =>
  typeof error === "object" && error !== null && runtimeStateResetRequiredErrors.has(error)
    ? error as RuntimeStateResetRequiredError
    : undefined;

const sqlColumn = (column: string): string => {
  if (!sqlIdentifierPattern.test(column)) throw new TypeError("SQLite column identifier is invalid.");
  return column;
};

const sqlString = (value: string): string => `'${value.replaceAll("'", "''")}'`;

const sqlStringList = (values: readonly string[]): string => values.map(sqlString).join(", ");

export const canonicalSqlTextCheck = (columnInput: string): string => {
  const column = sqlColumn(columnInput);
  return `instr(${column}, char(0)) = 0`;
};

export const canonicalUnsignedDecimalSqlCheck = (columnInput: string): string => {
  const column = sqlColumn(columnInput);
  return `(${canonicalSqlTextCheck(column)} AND length(${column}) >= 1 AND ` +
    `${column} NOT GLOB '*[^0-9]*' AND (${column} = '0' OR substr(${column}, 1, 1) BETWEEN '1' AND '9'))`;
};

const canonicalBase64UrlSqlCheck = (columnInput: string, byteLength: number): string => {
  const column = sqlColumn(columnInput);
  if (!Number.isSafeInteger(byteLength) || byteLength < 1) {
    throw new TypeError("Base64url byte length must be a positive safe integer.");
  }
  const encodedLength = Math.ceil(byteLength * 4 / 3);
  const trailingBytes = byteLength % 3;
  const terminalStride = trailingBytes === 1 ? 16 : trailingBytes === 2 ? 4 : 1;
  const terminalCharacters = Array.from(
    { length: base64UrlAlphabet.length / terminalStride },
    (_, index) => base64UrlAlphabet[index * terminalStride],
  ).join("");
  const terminalCheck = trailingBytes === 0
    ? ""
    : ` AND substr(${column}, ${encodedLength}, 1) GLOB '[${terminalCharacters}]'`;
  return `(${canonicalSqlTextCheck(column)} AND length(${column}) = ${encodedLength} AND ` +
    `${column} NOT GLOB '*[^A-Za-z0-9_-]*'${terminalCheck})`;
};

export const canonicalRuntimeIdentifierSqlCheck = (columnInput: string): string =>
  canonicalBase64UrlSqlCheck(columnInput, runtimeIdentifierByteLength);

export const canonicalRuntimeConfigurationMacSqlCheck = (columnInput: string): string =>
  canonicalBase64UrlSqlCheck(columnInput, runtimeConfigurationMacByteLength);

export const canonicalEvmChainIdSqlCheck = (columnInput: string): string => {
  const column = sqlColumn(columnInput);
  return `(${canonicalSqlTextCheck(column)} AND length(${column}) BETWEEN 8 AND 39 AND ` +
    `substr(${column}, 1, 7) = 'eip155:' AND length(substr(${column}, 8)) BETWEEN 1 AND 32 AND ` +
    `substr(${column}, 8) NOT GLOB '*[^0-9]*' AND substr(${column}, 8, 1) BETWEEN '1' AND '9')`;
};

export const canonicalEvmAddressSqlCheck = (columnInput: string): string => {
  const column = sqlColumn(columnInput);
  return `(${canonicalSqlTextCheck(column)} AND length(${column}) = 42 AND ` +
    `substr(${column}, 1, 2) = '0x' AND lower(${column}) = ${column} AND ` +
    `substr(${column}, 3) NOT GLOB '*[^0-9a-f]*')`;
};

export const canonicalHash32SqlCheck = (columnInput: string): string => {
  const column = sqlColumn(columnInput);
  return `(${canonicalSqlTextCheck(column)} AND length(${column}) = 66 AND ` +
    `substr(${column}, 1, 2) = '0x' AND lower(${column}) = ${column} AND ` +
    `substr(${column}, 3) NOT GLOB '*[^0-9a-f]*')`;
};

export const canonicalSha256HexSqlCheck = (columnInput: string): string => {
  const column = sqlColumn(columnInput);
  return `(${canonicalSqlTextCheck(column)} AND length(${column}) = 64 AND ` +
    `lower(${column}) = ${column} AND ${column} NOT GLOB '*[^0-9a-f]*')`;
};

export const canonicalSelectionRevisionSqlCheck = (columnInput: string): string =>
  canonicalBase64UrlSqlCheck(columnInput, tokenCatalogContractLimits.selectionRevisionBytes);

export const canonicalOfficialAssetSnapshotRevisionSqlCheck = (columnInput: string): string =>
  canonicalBase64UrlSqlCheck(columnInput, officialAssetSnapshotRevisionByteLength);

const walletStatuses = Object.freeze(Object.keys(walletConnectionStatusDefinitions));
export const currentSqliteSchemaSql = `CREATE TABLE local_profile (
  singleton INTEGER PRIMARY KEY CHECK (singleton = 1),
  profile_id TEXT NOT NULL UNIQUE CHECK (${canonicalRuntimeIdentifierSqlCheck("profile_id")}),
  created_at TEXT NOT NULL CHECK (${canonicalSqlTextCheck("created_at")})
) STRICT;
CREATE TABLE presentation_card (
  card_id TEXT NOT NULL PRIMARY KEY CHECK (${canonicalBase64UrlSqlCheck("card_id", operationIdByteLength)}),
  owner_generation TEXT NOT NULL CHECK (${canonicalRuntimeIdentifierSqlCheck("owner_generation")}),
  kind TEXT NOT NULL CHECK (kind IN (${sqlStringList(cardKinds)})),
  operation_id TEXT CHECK (operation_id IS NULL OR ${canonicalBase64UrlSqlCheck("operation_id", operationIdByteLength)}),
  record_json TEXT NOT NULL CHECK (octet_length(record_json) BETWEEN 1 AND ${presentationCardLimits.recordBytes}),
  phase TEXT GENERATED ALWAYS AS (CASE WHEN typeof(record_json) = 'text'
    AND octet_length(record_json) BETWEEN 1 AND ${presentationCardLimits.recordBytes} AND json_valid(record_json) = 1 THEN CASE
      WHEN json_extract(record_json, '$.kind') IS NOT kind THEN 'invalid'
      WHEN kind = 'preparing' THEN CASE json_extract(record_json, '$.creationState') WHEN 'creating' THEN 'creating' WHEN 'owner_lost' THEN 'closed' ELSE 'invalid' END
      WHEN kind = 'read' THEN CASE json_extract(record_json, '$.preparationState') WHEN 'pending' THEN 'pending' WHEN 'completed' THEN 'closed' WHEN 'failed' THEN 'closed' ELSE 'invalid' END
      ELSE CASE json_extract(record_json, '$.inputState') WHEN 'input_pending' THEN 'pending' WHEN 'input_closed' THEN 'closed' ELSE 'invalid' END
    END ELSE 'invalid' END) VIRTUAL,
  CHECK ((kind IN ('read', 'wallet_selection', 'preparing')) = (operation_id IS NULL)),
  UNIQUE (card_id, owner_generation)
) STRICT;
CREATE INDEX presentation_card_generation_phase ON presentation_card(owner_generation, phase, card_id);
CREATE TABLE presentation_publication (
  profile_id TEXT NOT NULL CHECK (${canonicalRuntimeIdentifierSqlCheck("profile_id")}),
  publication_key TEXT NOT NULL CHECK (${canonicalBase64UrlSqlCheck("publication_key", 32)}),
  card_id TEXT NOT NULL UNIQUE CHECK (${canonicalBase64UrlSqlCheck("card_id", operationIdByteLength)}),
  owner_generation TEXT NOT NULL CHECK (${canonicalRuntimeIdentifierSqlCheck("owner_generation")}),
  stage TEXT NOT NULL CHECK (stage IN ('creating', 'created')),
  PRIMARY KEY (profile_id, publication_key),
  FOREIGN KEY (profile_id) REFERENCES local_profile(profile_id) ON UPDATE RESTRICT ON DELETE RESTRICT,
  FOREIGN KEY (card_id, owner_generation) REFERENCES presentation_card(card_id, owner_generation) ON UPDATE RESTRICT ON DELETE RESTRICT
) STRICT, WITHOUT ROWID;
CREATE TABLE presentation_snapshot (
  snapshot_id TEXT NOT NULL PRIMARY KEY CHECK (
    ${canonicalSqlTextCheck("snapshot_id")} AND length(snapshot_id) = 71 AND
    substr(snapshot_id, 1, 7) = 'sha256:' AND lower(snapshot_id) = snapshot_id AND
    substr(snapshot_id, 8) NOT GLOB '*[^0-9a-f]*'
  ),
  contract_id TEXT NOT NULL CHECK (
    ${canonicalSqlTextCheck("contract_id")} AND length(contract_id) >= 1
  ),
  contract_version TEXT NOT NULL CHECK (
    ${canonicalUnsignedDecimalSqlCheck("contract_version")} AND contract_version != '0'
  ),
  input_bytes BLOB NOT NULL CHECK (
    typeof(input_bytes) = 'blob' AND length(input_bytes) BETWEEN 1 AND ${presentationSnapshotLimits.inputBytes}
  ),
  input_digest TEXT NOT NULL CHECK (${canonicalSha256HexSqlCheck("input_digest")}),
  result_bytes BLOB NOT NULL CHECK (
    typeof(result_bytes) = 'blob' AND length(result_bytes) BETWEEN 1 AND ${presentationSnapshotLimits.resultBytes}
  ),
  result_digest TEXT NOT NULL CHECK (${canonicalSha256HexSqlCheck("result_digest")}),
  result_chunk_digests_json TEXT NOT NULL CHECK (
    ${canonicalSqlTextCheck("result_chunk_digests_json")} AND
    length(CAST(result_chunk_digests_json AS BLOB)) BETWEEN 68 AND
      ${presentationSnapshotMetadataLimits.resultChunkDigestsBytes} AND
    json_valid(result_chunk_digests_json) = 1 AND
    json_type(result_chunk_digests_json) = 'array' AND
    json_array_length(result_chunk_digests_json) BETWEEN 1 AND
      ${Math.ceil(presentationSnapshotLimits.resultBytes /
        presentationSnapshotLimits.resultChunkBytes)}
  )
) STRICT, WITHOUT ROWID;
CREATE TABLE runtime_owner (
  singleton INTEGER PRIMARY KEY CHECK (singleton = 1),
  profile_id TEXT NOT NULL CHECK (${canonicalSqlTextCheck("profile_id")}),
  owner_instance_id TEXT NOT NULL CHECK (${canonicalRuntimeIdentifierSqlCheck("owner_instance_id")}),
  configuration_mac TEXT NOT NULL CHECK (${canonicalRuntimeConfigurationMacSqlCheck("configuration_mac")}),
  process_id INTEGER NOT NULL CHECK (process_id > 0),
  owner_revision TEXT NOT NULL CHECK (${canonicalUnsignedDecimalSqlCheck("owner_revision")}),
  acquired_at TEXT NOT NULL CHECK (${canonicalSqlTextCheck("acquired_at")}),
  FOREIGN KEY (profile_id) REFERENCES local_profile(profile_id) ON UPDATE RESTRICT ON DELETE RESTRICT
) STRICT;
CREATE TABLE chain (
  chain_id TEXT NOT NULL PRIMARY KEY CHECK (${canonicalEvmChainIdSqlCheck("chain_id")})
) STRICT, WITHOUT ROWID;
CREATE TABLE account_send_hold (
  chain_id TEXT NOT NULL CHECK (${canonicalEvmChainIdSqlCheck("chain_id")}),
  account_address TEXT NOT NULL CHECK (${canonicalEvmAddressSqlCheck("account_address")}),
  generation TEXT NOT NULL CHECK (${canonicalBase64UrlSqlCheck("generation", operationIdByteLength)}),
  PRIMARY KEY (chain_id, account_address),
  FOREIGN KEY (chain_id) REFERENCES chain(chain_id) ON UPDATE RESTRICT ON DELETE RESTRICT
) STRICT, WITHOUT ROWID;
CREATE TABLE transaction_ledger_revision (
  chain_id TEXT NOT NULL CHECK (${canonicalEvmChainIdSqlCheck("chain_id")}),
  account_address TEXT NOT NULL CHECK (${canonicalEvmAddressSqlCheck("account_address")}),
  revision INTEGER NOT NULL CHECK (revision >= 0),
  PRIMARY KEY (chain_id, account_address),
  FOREIGN KEY (chain_id) REFERENCES chain(chain_id) ON UPDATE RESTRICT ON DELETE RESTRICT
) STRICT, WITHOUT ROWID;
CREATE TABLE transaction_ledger (
  chain_id TEXT NOT NULL CHECK (${canonicalEvmChainIdSqlCheck("chain_id")}),
  transaction_hash TEXT NOT NULL CHECK (${canonicalHash32SqlCheck("transaction_hash")}),
  account_address TEXT NOT NULL CHECK (${canonicalEvmAddressSqlCheck("account_address")}),
  record_json TEXT NOT NULL CHECK (${canonicalSqlTextCheck("record_json")} AND json_valid(record_json) = 1 AND
    octet_length(record_json) BETWEEN 2 AND ${receiptActivityLimits.recordUtf8Bytes}),
  observed_sender TEXT GENERATED ALWAYS AS (CASE WHEN typeof(record_json) = 'text'
    AND octet_length(record_json) BETWEEN 2 AND ${receiptActivityLimits.recordUtf8Bytes} AND json_valid(record_json) = 1
    AND json_type(record_json, '$.observedTransaction.sender') = 'text'
    THEN json_extract(record_json, '$.observedTransaction.sender') END) VIRTUAL,
  observed_nonce TEXT GENERATED ALWAYS AS (CASE WHEN typeof(record_json) = 'text'
    AND octet_length(record_json) BETWEEN 2 AND ${receiptActivityLimits.recordUtf8Bytes} AND json_valid(record_json) = 1
    AND json_type(record_json, '$.observedTransaction.nonce') = 'text'
    THEN json_extract(record_json, '$.observedTransaction.nonce') END) VIRTUAL,
  reconciliation_candidate INTEGER GENERATED ALWAYS AS (CASE
    WHEN typeof(record_json) = 'text' AND octet_length(record_json) BETWEEN 2 AND ${receiptActivityLimits.recordUtf8Bytes}
      AND json_valid(record_json) = 1 THEN CASE
        WHEN json_extract(record_json, '$.account.chainId') = chain_id
          AND json_extract(record_json, '$.account.address') = account_address
          AND json_extract(record_json, '$.transactionHash') = transaction_hash
          AND observed_sender IS NOT NULL AND ${canonicalEvmAddressSqlCheck("observed_sender")}
          AND observed_nonce IS NOT NULL AND ${canonicalUnsignedDecimalSqlCheck("observed_nonce")}
          AND (length(observed_nonce) < ${maximumUint256.toString().length} OR
            (length(observed_nonce) = ${maximumUint256.toString().length} AND observed_nonce <= '${maximumUint256.toString()}'))
          AND (json_extract(record_json, '$.inspection.data.status') IN ('not_found', 'reorged') OR
            (json_extract(record_json, '$.inspection.data.status') IN ('pending', 'included') AND
              json_extract(record_json, '$.inspection.data.actualSender') = observed_sender AND
              json_extract(record_json, '$.inspection.data.nonce') = observed_nonce)) THEN CASE
            WHEN observed_sender != account_address THEN 0
            WHEN json_extract(record_json, '$.inspection.data.status') = 'included' AND
              coalesce(json_extract(record_json, '$.finalityUpdate.claim.finality.status'), json_extract(record_json, '$.inspection.data.finality.status')) = 'finalized' THEN 0
            ELSE 1 END
        ELSE 1 END
    ELSE 1 END) VIRTUAL,
  PRIMARY KEY (chain_id, transaction_hash),
  FOREIGN KEY (chain_id) REFERENCES chain(chain_id) ON UPDATE RESTRICT ON DELETE RESTRICT,
  FOREIGN KEY (chain_id, account_address) REFERENCES transaction_ledger_revision(chain_id, account_address)
    ON UPDATE RESTRICT ON DELETE RESTRICT
) STRICT, WITHOUT ROWID;
CREATE INDEX transaction_ledger_account ON transaction_ledger(chain_id, account_address, transaction_hash);
CREATE INDEX transaction_ledger_reconciliation ON transaction_ledger(chain_id, account_address, reconciliation_candidate, transaction_hash);
CREATE TABLE robinhood_asset_snapshot (
  chain_id TEXT NOT NULL PRIMARY KEY CHECK (${canonicalEvmChainIdSqlCheck("chain_id")}),
  source_uri TEXT NOT NULL CHECK (source_uri = ${sqlString(officialAssetSourceDefinition.sourceUri)}),
  source_observed_at TEXT NOT NULL CHECK (${canonicalSqlTextCheck("source_observed_at")}),
  raw_response_digest TEXT NOT NULL CHECK (${canonicalHash32SqlCheck("raw_response_digest")}),
  refresh_failed INTEGER NOT NULL DEFAULT 0 CHECK (refresh_failed IN (0, 1)),
  member_set_digest TEXT NOT NULL CHECK (${canonicalHash32SqlCheck("member_set_digest")}),
  candidate_list_digest TEXT NOT NULL CHECK (${canonicalHash32SqlCheck("candidate_list_digest")}),
  revision TEXT NOT NULL CHECK (${canonicalOfficialAssetSnapshotRevisionSqlCheck("revision")}),
  updated_at TEXT NOT NULL CHECK (${canonicalSqlTextCheck("updated_at")}),
  FOREIGN KEY (chain_id) REFERENCES chain(chain_id) ON UPDATE RESTRICT ON DELETE RESTRICT
) STRICT, WITHOUT ROWID;
CREATE TABLE robinhood_asset (
  chain_id TEXT NOT NULL CHECK (${canonicalEvmChainIdSqlCheck("chain_id")}),
  contract_address TEXT NOT NULL CHECK (${canonicalEvmAddressSqlCheck("contract_address")}),
  asset_uid TEXT NOT NULL CHECK (${canonicalHash32SqlCheck("asset_uid")}),
  asset_status TEXT NOT NULL CHECK (asset_status IN (${officialAssetStatusSchema.options.map(sqlString).join(", ")})),
  source_name TEXT CHECK (source_name IS NULL OR (${canonicalSqlTextCheck("source_name")} AND length(CAST(source_name AS BLOB)) <= ${tokenDisplayTextLimits.utf8Bytes})),
  source_symbol TEXT CHECK (source_symbol IS NULL OR (${canonicalSqlTextCheck("source_symbol")} AND length(CAST(source_symbol AS BLOB)) <= ${tokenDisplayTextLimits.utf8Bytes})),
  PRIMARY KEY (chain_id, contract_address),
  UNIQUE (chain_id, asset_uid),
  FOREIGN KEY (chain_id) REFERENCES robinhood_asset_snapshot(chain_id)
    ON UPDATE RESTRICT ON DELETE CASCADE
) STRICT, WITHOUT ROWID;
CREATE TABLE contract (
  chain_id TEXT NOT NULL CHECK (${canonicalEvmChainIdSqlCheck("chain_id")}),
  contract_address TEXT NOT NULL CHECK (${canonicalEvmAddressSqlCheck("contract_address")}),
  PRIMARY KEY (chain_id, contract_address),
  FOREIGN KEY (chain_id) REFERENCES chain(chain_id) ON UPDATE RESTRICT ON DELETE RESTRICT
) STRICT, WITHOUT ROWID;
CREATE TABLE token_contract (
  chain_id TEXT NOT NULL CHECK (${canonicalEvmChainIdSqlCheck("chain_id")}),
  contract_address TEXT NOT NULL CHECK (${canonicalEvmAddressSqlCheck("contract_address")}),
  PRIMARY KEY (chain_id, contract_address),
  FOREIGN KEY (chain_id, contract_address) REFERENCES contract(chain_id, contract_address)
    ON UPDATE RESTRICT ON DELETE RESTRICT
) STRICT, WITHOUT ROWID;
CREATE TABLE token_contract_inspection (
  chain_id TEXT NOT NULL CHECK (${canonicalEvmChainIdSqlCheck("chain_id")}),
  contract_address TEXT NOT NULL CHECK (${canonicalEvmAddressSqlCheck("contract_address")}),
  inspection_digest TEXT NOT NULL CHECK (${canonicalHash32SqlCheck("inspection_digest")}),
  result_bytes BLOB NOT NULL CHECK (
    typeof(result_bytes) = 'blob' AND
    length(result_bytes) BETWEEN 2 AND ${tokenInspectionPersistenceLimits.resultBytes}
  ),
  PRIMARY KEY (chain_id, contract_address, inspection_digest),
  FOREIGN KEY (chain_id, contract_address)
    REFERENCES token_contract(chain_id, contract_address)
    ON UPDATE RESTRICT ON DELETE RESTRICT
) STRICT, WITHOUT ROWID;
CREATE TABLE account (
  profile_id TEXT NOT NULL CHECK (${canonicalSqlTextCheck("profile_id")}),
  chain_id TEXT NOT NULL CHECK (${canonicalEvmChainIdSqlCheck("chain_id")}),
  account_address TEXT NOT NULL CHECK (${canonicalEvmAddressSqlCheck("account_address")}),
  PRIMARY KEY (profile_id, chain_id, account_address),
  FOREIGN KEY (profile_id) REFERENCES local_profile(profile_id) ON UPDATE RESTRICT ON DELETE RESTRICT,
  FOREIGN KEY (chain_id) REFERENCES chain(chain_id) ON UPDATE RESTRICT ON DELETE RESTRICT
) STRICT, WITHOUT ROWID;
CREATE TABLE account_token_selection_state (
  profile_id TEXT NOT NULL CHECK (${canonicalSqlTextCheck("profile_id")}),
  chain_id TEXT NOT NULL CHECK (${canonicalEvmChainIdSqlCheck("chain_id")}),
  account_address TEXT NOT NULL CHECK (${canonicalEvmAddressSqlCheck("account_address")}),
  revision TEXT NOT NULL CHECK (${canonicalSelectionRevisionSqlCheck("revision")}),
  defaults_initialized INTEGER NOT NULL CHECK (defaults_initialized IN (0, 1)),
  created_at TEXT NOT NULL CHECK (${canonicalSqlTextCheck("created_at")}),
  updated_at TEXT NOT NULL CHECK (${canonicalSqlTextCheck("updated_at")}),
  PRIMARY KEY (profile_id, chain_id, account_address),
  FOREIGN KEY (profile_id, chain_id, account_address)
    REFERENCES account(profile_id, chain_id, account_address)
    ON UPDATE RESTRICT ON DELETE RESTRICT
) STRICT, WITHOUT ROWID;
CREATE TABLE account_token_selection (
  profile_id TEXT NOT NULL CHECK (${canonicalSqlTextCheck("profile_id")}),
  chain_id TEXT NOT NULL CHECK (${canonicalEvmChainIdSqlCheck("chain_id")}),
  account_address TEXT NOT NULL CHECK (${canonicalEvmAddressSqlCheck("account_address")}),
  token_address TEXT NOT NULL CHECK (${canonicalEvmAddressSqlCheck("token_address")}),
  inspection_digest TEXT CHECK (
    inspection_digest IS NULL OR ${canonicalHash32SqlCheck("inspection_digest")}
  ),
  included INTEGER NOT NULL CHECK (included IN (0, 1)),
  revision TEXT NOT NULL CHECK (${canonicalSelectionRevisionSqlCheck("revision")}),
  created_at TEXT NOT NULL CHECK (${canonicalSqlTextCheck("created_at")}),
  updated_at TEXT NOT NULL CHECK (${canonicalSqlTextCheck("updated_at")}),
  PRIMARY KEY (profile_id, chain_id, account_address, token_address),
  FOREIGN KEY (profile_id, chain_id, account_address)
    REFERENCES account_token_selection_state(profile_id, chain_id, account_address)
    ON UPDATE RESTRICT ON DELETE RESTRICT,
  FOREIGN KEY (chain_id, token_address)
    REFERENCES token_contract(chain_id, contract_address)
    ON UPDATE RESTRICT ON DELETE RESTRICT
) STRICT, WITHOUT ROWID;
CREATE INDEX account_token_selection_token_fk
  ON account_token_selection(chain_id, token_address);
CREATE TABLE token_selection_operation (
  profile_id TEXT NOT NULL CHECK (${canonicalSqlTextCheck("profile_id")}),
  operation_id TEXT NOT NULL PRIMARY KEY CHECK (
    ${canonicalBase64UrlSqlCheck("operation_id", operationIdByteLength)}
  ),
  kind TEXT NOT NULL CHECK (kind IN (${sqlStringList(tokenCatalogOperationKinds)})),
  initiated_by TEXT NOT NULL CHECK (initiated_by IN (${sqlStringList(tokenCatalogInitiators)})),
  review_digest TEXT NOT NULL CHECK (${canonicalHash32SqlCheck("review_digest")}),
  chain_id TEXT NOT NULL CHECK (${canonicalEvmChainIdSqlCheck("chain_id")}),
  account_address TEXT NOT NULL CHECK (${canonicalEvmAddressSqlCheck("account_address")}),
  token_address TEXT NOT NULL CHECK (${canonicalEvmAddressSqlCheck("token_address")}),
  operation_json BLOB NOT NULL CHECK (
    typeof(operation_json) = 'blob' AND
    length(operation_json) BETWEEN 2 AND ${persistedOperationJsonLimits.tokenSelectionBytes}
  ),
  FOREIGN KEY (profile_id) REFERENCES local_profile(profile_id)
    ON UPDATE RESTRICT ON DELETE RESTRICT
) STRICT, WITHOUT ROWID;
CREATE TABLE wallet_operation (
  profile_id TEXT NOT NULL CHECK (${canonicalSqlTextCheck("profile_id")}),
  operation_id TEXT NOT NULL PRIMARY KEY CHECK (
    ${canonicalBase64UrlSqlCheck("operation_id", operationIdByteLength)}
  ),
  kind TEXT NOT NULL CHECK (kind IN (${sqlStringList(walletOperationKinds)})),
  initiated_by TEXT NOT NULL CHECK (initiated_by IN (${sqlStringList(walletInitiators)})),
  review_digest TEXT NOT NULL CHECK (${canonicalHash32SqlCheck("review_digest")}),
  connection_revision TEXT NOT NULL CHECK (${canonicalUnsignedDecimalSqlCheck("connection_revision")}),
  state TEXT NOT NULL CHECK (state IN (${sqlStringList(walletOperationStates)})),
  created_at TEXT NOT NULL CHECK (${canonicalSqlTextCheck("created_at")}),
  action_expires_at TEXT NOT NULL CHECK (${canonicalSqlTextCheck("action_expires_at")}),
  operation_json BLOB NOT NULL CHECK (
    typeof(operation_json) = 'blob' AND
    length(operation_json) BETWEEN 2 AND ${persistedOperationJsonLimits.walletBytes}
  ),
  FOREIGN KEY (profile_id) REFERENCES local_profile(profile_id)
    ON UPDATE RESTRICT ON DELETE RESTRICT
) STRICT, WITHOUT ROWID;
CREATE UNIQUE INDEX wallet_operation_one_active
  ON wallet_operation(profile_id)
  WHERE state IN (${sqlStringList(walletNonterminalOperationStates)});
CREATE TABLE wallet_review (
  profile_id TEXT NOT NULL,
  operation_id TEXT PRIMARY KEY CHECK (${canonicalBase64UrlSqlCheck("operation_id", operationIdByteLength)}),
  review_json BLOB NOT NULL CHECK (typeof(review_json) = 'blob' AND length(review_json) BETWEEN 2 AND ${persistedOperationJsonLimits.walletBytes}),
  input_json BLOB NOT NULL CHECK (typeof(input_json) = 'blob' AND length(input_json) BETWEEN 2 AND ${walletReviewRequestUtf8Bytes}),
  FOREIGN KEY (profile_id) REFERENCES local_profile(profile_id) ON UPDATE RESTRICT ON DELETE RESTRICT
) STRICT, WITHOUT ROWID;
CREATE TABLE token_selection_review (
  profile_id TEXT NOT NULL,
  operation_id TEXT PRIMARY KEY CHECK (${canonicalBase64UrlSqlCheck("operation_id", operationIdByteLength)}),
  input_json BLOB NOT NULL CHECK (typeof(input_json) = 'blob' AND length(input_json) BETWEEN 2 AND ${presentationSnapshotLimits.inputBytes}),
  result_json BLOB NOT NULL CHECK (typeof(result_json) = 'blob' AND length(result_json) BETWEEN 2 AND ${persistedOperationJsonLimits.tokenSelectionBytes}),
  FOREIGN KEY (profile_id) REFERENCES local_profile(profile_id) ON UPDATE RESTRICT ON DELETE RESTRICT
) STRICT, WITHOUT ROWID;
CREATE TABLE current_wallet_connection (
  singleton INTEGER PRIMARY KEY CHECK (singleton = 1),
  profile_id TEXT NOT NULL CHECK (${canonicalSqlTextCheck("profile_id")}),
  revision INTEGER NOT NULL CHECK (revision >= 0),
  product_recovery_json BLOB CHECK (product_recovery_json IS NULL OR
    (typeof(product_recovery_json) = 'blob' AND length(product_recovery_json) BETWEEN 2 AND ${walletAuthorityRecoveryLimits.productBytes})),
  cleanup_recovery_json BLOB CHECK (cleanup_recovery_json IS NULL OR
    (typeof(cleanup_recovery_json) = 'blob' AND length(cleanup_recovery_json) BETWEEN 2 AND ${walletAuthorityRecoveryLimits.cleanupBytes})),
  status TEXT NOT NULL CHECK (status IN (${sqlStringList(walletStatuses)})),
  reason TEXT CHECK (reason IS NULL OR ${canonicalSqlTextCheck("reason")}),
  connection_id TEXT CHECK (connection_id IS NULL OR ${canonicalSqlTextCheck("connection_id")}),
  expires_at TEXT CHECK (expires_at IS NULL OR ${canonicalSqlTextCheck("expires_at")}),
  session_count TEXT CHECK (session_count IS NULL OR (${canonicalUnsignedDecimalSqlCheck("session_count")} AND session_count != '0')),
  updated_at TEXT NOT NULL CHECK (${canonicalSqlTextCheck("updated_at")}),
  FOREIGN KEY (profile_id) REFERENCES local_profile(profile_id) ON UPDATE RESTRICT ON DELETE RESTRICT,
  CHECK (status != 'connected' OR (product_recovery_json IS NULL AND cleanup_recovery_json IS NULL)),
  ${walletConnectionFieldPresenceCheckSql}
) STRICT;
CREATE TABLE wallet_namespace (
  namespace_key TEXT PRIMARY KEY CHECK (${canonicalSqlTextCheck("namespace_key")}),
  methods_json TEXT NOT NULL CHECK (${canonicalSqlTextCheck("methods_json")}),
  events_json TEXT NOT NULL CHECK (${canonicalSqlTextCheck("events_json")}),
  chains_json TEXT CHECK (chains_json IS NULL OR ${canonicalSqlTextCheck("chains_json")})
) STRICT, WITHOUT ROWID;
CREATE TABLE wallet_namespace_account (
  namespace_key TEXT NOT NULL,
  account_id TEXT NOT NULL CHECK (${canonicalSqlTextCheck("account_id")}),
  profile_id TEXT NOT NULL,
  native_chain_id TEXT,
  native_address TEXT,
  PRIMARY KEY (namespace_key, account_id),
  CHECK ((native_chain_id IS NULL) = (native_address IS NULL)),
  FOREIGN KEY (namespace_key) REFERENCES wallet_namespace(namespace_key) ON UPDATE RESTRICT ON DELETE RESTRICT,
  FOREIGN KEY (profile_id) REFERENCES local_profile(profile_id) ON UPDATE RESTRICT ON DELETE RESTRICT,
  FOREIGN KEY (profile_id, native_chain_id, native_address) REFERENCES account(profile_id, chain_id, account_address)
    ON UPDATE RESTRICT ON DELETE RESTRICT
) STRICT, WITHOUT ROWID;
CREATE TABLE wallet_revalidation_source (
  source_id TEXT PRIMARY KEY CHECK (${canonicalSqlTextCheck("source_id")})
) STRICT, WITHOUT ROWID;
CREATE TABLE wallet_account_preference (
  profile_id TEXT NOT NULL,
  chain_id TEXT NOT NULL CHECK (${canonicalEvmChainIdSqlCheck("chain_id")}),
  connection_id TEXT CHECK (connection_id IS NULL OR ${canonicalSqlTextCheck("connection_id")}),
  account_address TEXT CHECK (account_address IS NULL OR ${canonicalEvmAddressSqlCheck("account_address")}),
  selection_revision INTEGER NOT NULL CHECK (selection_revision >= 0),
  PRIMARY KEY (profile_id, chain_id),
  CHECK (account_address IS NULL OR connection_id IS NOT NULL),
  FOREIGN KEY (profile_id) REFERENCES local_profile(profile_id) ON UPDATE RESTRICT ON DELETE RESTRICT,
  FOREIGN KEY (profile_id, chain_id, account_address) REFERENCES account(profile_id, chain_id, account_address)
    ON UPDATE RESTRICT ON DELETE RESTRICT
) STRICT, WITHOUT ROWID;`;

interface SqliteSchemaTuple {
  readonly type: Buffer;
  readonly name: Buffer;
  readonly tableName: Buffer;
  readonly sql: Buffer | null;
}

interface SqliteSchemaReference {
  readonly tuples: readonly SqliteSchemaTuple[];
  readonly rowCount: number;
  readonly maximumTypeBytes: number;
  readonly maximumNameBytes: number;
  readonly maximumTableNameBytes: number;
  readonly maximumSqlBytes: number;
  readonly totalTupleBytes: number;
}

interface ReferenceSchemaRow {
  readonly type: unknown;
  readonly name: unknown;
  readonly tableName: unknown;
  readonly sql: unknown;
}

interface CandidateSchemaRow {
  readonly typeStorage: unknown;
  readonly typeBytes: unknown;
  readonly nameStorage: unknown;
  readonly nameBytes: unknown;
  readonly tableNameStorage: unknown;
  readonly tableNameBytes: unknown;
  readonly sqlStorage: unknown;
  readonly sqlBytes: unknown;
}

const tupleByteLength = (tuple: SqliteSchemaTuple): number =>
  tuple.type.length + tuple.name.length + tuple.tableName.length + 1 + (tuple.sql?.length ?? 0);

const compareBytes = (left: Buffer, right: Buffer): number => Buffer.compare(left, right);

const compareSchemaTuples = (left: SqliteSchemaTuple, right: SqliteSchemaTuple): number => {
  const type = compareBytes(left.type, right.type);
  if (type !== 0) return type;
  const name = compareBytes(left.name, right.name);
  if (name !== 0) return name;
  const tableName = compareBytes(left.tableName, right.tableName);
  if (tableName !== 0) return tableName;
  if (left.sql === null || right.sql === null) {
    if (left.sql === right.sql) return 0;
    return left.sql === null ? -1 : 1;
  }
  return compareBytes(left.sql, right.sql);
};

const sameSchemaTuple = (left: SqliteSchemaTuple, right: SqliteSchemaTuple): boolean =>
  compareSchemaTuples(left, right) === 0;

const referenceText = (value: unknown): Buffer => {
  if (typeof value !== "string") throw new TypeError("Current SQLite reference schema is invalid.");
  return Buffer.from(value, "utf8");
};

const buildCurrentSqliteSchemaReference = (): SqliteSchemaReference => {
  const database = new Database(":memory:");
  try {
    database.exec(currentSqliteSchemaSql);
    const rows = database.prepare(`SELECT type, name, tbl_name AS tableName, sql
      FROM sqlite_schema`).all() as ReferenceSchemaRow[];
    if (rows.length === 0) throw new TypeError("Current SQLite reference schema is empty.");
    const tuples = rows.map((row): SqliteSchemaTuple => Object.freeze({
      type: referenceText(row.type),
      name: referenceText(row.name),
      tableName: referenceText(row.tableName),
      sql: row.sql === null ? null : referenceText(row.sql),
    })).sort(compareSchemaTuples);
    let maximumTypeBytes = 0;
    let maximumNameBytes = 0;
    let maximumTableNameBytes = 0;
    let maximumSqlBytes = 0;
    let totalTupleBytes = 0;
    for (const tuple of tuples) {
      maximumTypeBytes = Math.max(maximumTypeBytes, tuple.type.length);
      maximumNameBytes = Math.max(maximumNameBytes, tuple.name.length);
      maximumTableNameBytes = Math.max(maximumTableNameBytes, tuple.tableName.length);
      maximumSqlBytes = Math.max(maximumSqlBytes, tuple.sql?.length ?? 0);
      totalTupleBytes += tupleByteLength(tuple);
    }
    return Object.freeze({
      tuples: Object.freeze(tuples),
      rowCount: tuples.length,
      maximumTypeBytes,
      maximumNameBytes,
      maximumTableNameBytes,
      maximumSqlBytes,
      totalTupleBytes,
    });
  } finally {
    database.close();
  }
};

let currentSqliteSchemaReference: SqliteSchemaReference | undefined;

const getCurrentSqliteSchemaReference = (): SqliteSchemaReference => {
  currentSqliteSchemaReference ??= buildCurrentSqliteSchemaReference();
  return currentSqliteSchemaReference;
};

const candidateTextBytes = (value: unknown): Buffer => {
  if (!Buffer.isBuffer(value)) throw new TypeError("SQLite schema byte projection is invalid.");
  return value;
};

const readCandidateSqliteSchema = (
  database: Database.Database,
  reference: SqliteSchemaReference,
): readonly SqliteSchemaTuple[] | undefined => {
  const rows = database.prepare(`SELECT
      typeof(type) AS typeStorage,
      substr(CAST(type AS BLOB), 1, ?) AS typeBytes,
      typeof(name) AS nameStorage,
      substr(CAST(name AS BLOB), 1, ?) AS nameBytes,
      typeof(tbl_name) AS tableNameStorage,
      substr(CAST(tbl_name AS BLOB), 1, ?) AS tableNameBytes,
      typeof(sql) AS sqlStorage,
      CASE WHEN sql IS NULL THEN NULL ELSE substr(CAST(sql AS BLOB), 1, ?) END AS sqlBytes
    FROM sqlite_schema
    LIMIT ?`).iterate(
      reference.maximumTypeBytes + 1,
      reference.maximumNameBytes + 1,
      reference.maximumTableNameBytes + 1,
      reference.maximumSqlBytes + 1,
      reference.rowCount + 1,
    ) as IterableIterator<CandidateSchemaRow>;
  const tuples: SqliteSchemaTuple[] = [];
  let totalTupleBytes = 0;
  for (const row of rows) {
    if (tuples.length === reference.rowCount) return undefined;
    if (
      row.typeStorage !== "text" || row.nameStorage !== "text" ||
      row.tableNameStorage !== "text" ||
      (row.sqlStorage !== "null" && row.sqlStorage !== "text")
    ) return undefined;
    const type = candidateTextBytes(row.typeBytes);
    const name = candidateTextBytes(row.nameBytes);
    const tableName = candidateTextBytes(row.tableNameBytes);
    const sql = row.sqlStorage === "null" ? null : candidateTextBytes(row.sqlBytes);
    if (
      type.length > reference.maximumTypeBytes ||
      name.length > reference.maximumNameBytes ||
      tableName.length > reference.maximumTableNameBytes ||
      (sql?.length ?? 0) > reference.maximumSqlBytes
    ) return undefined;
    const tuple = Object.freeze({ type, name, tableName, sql });
    totalTupleBytes += tupleByteLength(tuple);
    if (totalTupleBytes > reference.totalTupleBytes) return undefined;
    tuples.push(tuple);
  }
  if (tuples.length !== reference.rowCount) return undefined;
  return Object.freeze(tuples.sort(compareSchemaTuples));
};

export const hasExactCurrentSqliteStructure = (database: Database.Database): boolean => {
  const reference = getCurrentSqliteSchemaReference();
  const candidate = readCandidateSqliteSchema(database, reference);
  return candidate !== undefined && candidate.every((tuple, index) => {
    const expected = reference.tuples[index];
    return expected !== undefined && sameSchemaTuple(tuple, expected);
  });
};
