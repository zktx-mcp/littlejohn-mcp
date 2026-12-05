import type {PreparedTokenSelectionReview, TokenSelectionReviewSource} from "../token-catalog/review-source.js";
import {tokenCatalogApplicationContracts, type TokenSelectionReviewRequest, type TokenSelectionReviewResult} from "../token-catalog/contracts.js";
import {walletManagementContracts} from "../wallet/management-contracts.js";
import type {CardDecisionAdmission} from "../interfaces/mcp-app/card-contract.js";
import {walletBoundAccountReferenceSchema} from "../wallet/bound-account-contract.js";
import {parseWalletReview, walletReviewDigest, walletOperationInputLimits, walletOperationFailureCodes, walletReviewRequestUtf8Bytes, walletDisconnectTargetsSchema, walletDisconnectManifestSchema,
  walletDisconnectTargetSchema, walletTargetSnapshotReferenceSchema, type WalletReview, type WalletTargetSnapshotReference, type WalletDisconnectTarget} from "../wallet/operation-contract.js";
import type {WalletReviewStore, WalletPreparedReview} from "../wallet/contracts.js";
import {createWalletFailure, WalletOperationError} from "../wallet/operation-error.js";
import {parseCaip10EvmAccount} from "../evm/address-input.js";
import { walletAccountPermissions, walletNamespacesSchema, walletAccountChain, type WalletNamespace } from "../wallet/account-admission.js";
import { walletConnectionIdSchema } from "../wallet/connection-contract.js";
import {walletProductRecoverySchema, walletCleanupRecoverySchema, type WalletProductRecovery, type WalletCleanupRecovery} from "../wallet/authority-recovery.js";
import { parseWalletLocalRevision, nextWalletLocalRevision, walletLocalRevisionMaximum } from "../wallet/local-revision.js";
import { walletAccountSelectionInputSchema, walletSelectAccountInputSchema, walletSelectAccountSuccessSchema, type WalletAccountPreference, type WalletSelectAccountInput, type WalletSelectAccountSuccess } from "../wallet/account-selection-contract.js";
import { walletSdkCollectionLimit } from "../wallet/session-limits.js";
import { productChainId, productChainIds } from "../registry/client.js";
import { CardError } from "../interfaces/mcp-app/card-errors.js";
import { createPresentationCardStore } from "./presentation-card-store.js";
import type { PresentationCardStore } from "../interfaces/mcp-app/card-contract.js";
import { createPresentationSnapshot } from "./presentation-snapshot-server.js";
import { randomBytes } from "node:crypto";
import { createOperationId } from "./operation-id.js";
import { link, lstat, opendir, unlink } from "node:fs/promises";
import { basename, dirname, resolve } from "node:path";

import Database from "better-sqlite3";
import { ledgerRevisionSchema, ledgerRevisionMaximum } from "../receipt-activity/admission.js";
import { ReceiptActivityError } from "../receipt-activity/errors.js";
import { receiptActivityLimits } from "../receipt-activity/limits.js";
import { recordReceiptInspection, type LedgerInspectionInput, type LedgerInspectionCommit, transactionLedgerRecordSchema, assertLedgerTransition, type TransactionLedgerRecord, type TransactionLedgerStore } from "../receipt-activity/contracts.js";
import {getChainOperationFailure} from "../chain/errors.js";

import {canonicalJsonStringify, captureCanonicalJson, compareCodePointSequences, isStrictlyOrderedUnique, decodeCanonicalBase64Url, deepFreezeValue, operationIdByteLength, operationIdSchema, parseHash32, parseCapabilityDataAt, parseUtcTimestamp, sha256Bytes, tokenDisplayTextLimits, type CanonicalJson, type UnsignedDecimal, type UtcTimestamp} from "../core/index.js";
import {erc20AssetIdentitySchema} from "../evm/amounts.js";
import {evmAccountIdentitySchema, sameEvmAccountIdentity, parseEvmAccountIdentity, parseEvmChainId, parseEvmContractIdentity, type EvmAccountIdentity, type EvmChainId} from "../evm/identities.js";
import {walletConnectionCapability} from "../wallet/connection-capability.js";
import {walletConnectionLimits, walletConnectionStatusDefinitions, type WalletConnectionData} from "../wallet/connection-contract.js";
import {
  parsePresentationContractIdentity,
  presentationSnapshotIdentity,
  presentationSnapshotIdPattern,
  presentationSnapshotLimits,
  presentationSnapshotMetadataLimits,
  type PresentationSnapshotRecord,
  type PresentationSnapshotMetadata,
  type PresentationSnapshotResult,
  type PresentationSnapshotStore,
  type PresentationSnapshotUnavailableReason,
} from "./presentation-snapshot.js";
import {
  assertCommittedOfficialAssetSnapshot,
  assertRobinhoodOfficialAssetSourceObservation,
  assertOfficialAssetSourceMember,
  defaultStockTokenManifest, defaultAssetsForChain,
  findOfficialAssetMember,
  isActiveOfficialAsset,
  officialAssetStatusSchema,
  officialAssetSnapshotRevisionByteLength,
  officialAssetSnapshotRevisionSchema,
  officialAssetSourceDefinition,
  type StockFactoryVerification,
  stockFactoryVerificationSchema,
  type CommittedOfficialAssetSnapshot,
  type OfficialAssetSnapshotStore,
  type OfficialAssetSourceMember,
} from "../registry/index.js";
import {
  createTokenAdditionReviewProjection,
  parseTokenCatalogOperation,
  parseTokenInspectionWithDigest,
  tokenCatalogContractLimits,
  tokenSelectionDirectActionSchema,
  tokenInspectionDigest,
  tokenInspectionSuccessSchema,
  tokenSelectionSchema,
  tokenSelectionDetailSchema,
  tokenSelectionRevisionSchema,
  tokenSelectionSetRevisionSchema,
  tokenSelectionStateSchema,
  type TokenCatalogOperation,
  type TokenInspectionSuccess,
  type TokenSelection,
  type TokenSelectionDetail,
  type TokenSelectionState,
} from "../token-catalog/contracts.js";
import { TokenCatalogOperationError } from "../token-catalog/operation-error.js";
import {
  tokenCatalogInitiators,
  tokenCatalogOperationKinds,
} from "../token-catalog/state.js";
import type {
  AccountTokenSelectionReadPort,
  AccountTokenSelectionStore,
  TokenCatalogQueryStore,
  TokenSelectionActionCommand,
  TokenCatalogStore,
  TokenSelectionPage,
} from "../token-catalog/ports.js";
import {
  assertWalletOperationTransition,
  parseWalletManagementOperation,
  type WalletManagementOperation,
  type WalletNonterminalManagementOperation,
} from "../wallet/operation-contract.js";
import {
  isWalletOperationTerminalState,
  walletNonterminalOperationStates,
  walletInitiators,
  walletOperationKinds,
  walletOperationStates,
} from "../wallet/operation-state.js";
import type {
  WalletOperationStore,
  WalletOperationTransitionCommand,
} from "../wallet/contracts.js";
import { getRuntimeOperationFailure, RuntimeOperationError, StoredRowReadError } from "./errors.js";
import {
  syncDirectory,
  attestOwnerOnlyStateFile,
  acquireOwnerOnlyStateFileLease,
  createOwnerOnlyStateFile,
  sameOwnerOnlyStateFileIdentity,
  type OwnerOnlyStateFileLease,
  type OwnerOnlyStateFileObservation,
} from "./paths.js";
import {
  createProfileId,
  parseOwnerInstanceId,
  parseProfileId,
  parseRuntimeConfigurationMac,
  parseRuntimeRevision,
  runtimeConfigurationMacByteLength,
  runtimeIdentifierByteLength,
  type OwnerInstanceId,
  type ProfileId,
  type RuntimeConfigurationMac,
  type RuntimeRevision,
} from "./runtime-identity.js";
import { internalCanonicalJsonResponseLimitBytes } from "./http-limits.js";
import {
  createRuntimeStateResetRequiredError,
  currentSqliteSchemaSql,
  getRuntimeStateResetRequiredError,
  hasExactCurrentSqliteStructure,
  persistedOperationJsonLimits,
  tokenInspectionPersistenceLimits,
} from "./sqlite-schema.js";
import {
  assertWalletConnectionStorageSize,
  walletConnectionStorageLimits,
  decodeWalletConnectionStorage,
  encodeWalletConnectionStorage,
  type WalletConnectionStorageRow,
} from "./wallet-connection-storage.js";
import type {
  WalletConnectionRecord,
  WalletProjectionStore,
} from "./wallet-projection.js";

const sqliteOperationalLimits = Object.freeze({
  busyTimeoutMilliseconds: 5_000,
  artifactSetAttempts: 8,
});

const runtimeOwnerRevisionBytes = internalCanonicalJsonResponseLimitBytes;
type SqliteRow = Readonly<Record<string, unknown>>;
interface SqliteScalar<Value> {
  projection(qualifier?: string): string;
  read(row: SqliteRow): Value;
}

const decodeStoredUtf8 = (bytes: Buffer): string =>
  new TextDecoder("utf-8", { fatal: true, ignoreBOM: true }).decode(bytes);

const sqlColumnReference = (column: string, qualifier: string): string => {
  if (!/^[a-z][a-z0-9_]*$/u.test(column) ||
    (qualifier !== "" && !/^[a-z][a-z0-9_]*$/u.test(qualifier))) {
    throw new TypeError("SQLite column reference is invalid.");
  }
  return qualifier === "" ? column : `${qualifier}.${column}`;
};

const boundedSqlBytes = (
  column: string,
  alias: string,
  storageClass: "text" | "blob",
  maximumBytes: number,
  nullable: boolean,
): SqliteScalar<Buffer | null> => {
  if (!/^[a-z][a-zA-Z0-9]*$/u.test(alias) ||
    !Number.isSafeInteger(maximumBytes) || maximumBytes < 1) {
    throw new TypeError("SQLite byte projection is invalid.");
  }
  return Object.freeze({
    projection(qualifier = ""): string {
      const reference = sqlColumnReference(column, qualifier);
      return `typeof(${reference}) AS ${alias}StorageClass, ` +
        `octet_length(${reference}) AS ${alias}ByteLength, ` +
        `CASE WHEN typeof(${reference}) = '${storageClass}' AND ` +
        `octet_length(${reference}) <= ${maximumBytes} ` +
        `THEN CAST(${reference} AS BLOB) END AS ${alias}`;
    },
    read(row: SqliteRow): Buffer | null {
      const kind = row[`${alias}StorageClass`];
      const length = row[`${alias}ByteLength`];
      const value = row[alias];
      if (nullable && kind === "null" && length === null && value === null) return null;
      if (kind !== storageClass || !Number.isSafeInteger(length) ||
        (length as number) < 0 || (length as number) > maximumBytes ||
        !Buffer.isBuffer(value) || value.length !== length) {
        throw new TypeError("Stored SQLite scalar is invalid.");
      }
      return value;
    },
  });
};

function boundedSqlText(column: string, alias: string, maximumBytes: number): SqliteScalar<string>;
function boundedSqlText(
  column: string, alias: string, maximumBytes: number, nullable: true,
): SqliteScalar<string | null>;
function boundedSqlText(
  column: string, alias: string, maximumBytes: number, nullable = false,
): SqliteScalar<string | null> {
  const bytes = boundedSqlBytes(column, alias, "text", maximumBytes, nullable);
  return Object.freeze({
    projection: bytes.projection,
    read(row: SqliteRow): string | null {
      const value = bytes.read(row);
      return value === null ? null : decodeStoredUtf8(value);
    },
  });
}

const boundedSqlBlob = (column: string, alias: string, maximumBytes: number): SqliteScalar<Buffer> => {
  const bytes = boundedSqlBytes(column, alias, "blob", maximumBytes, false);
  return Object.freeze({
    projection: bytes.projection,
    read(row: SqliteRow): Buffer {
      const value = bytes.read(row);
      if (value === null) throw new TypeError("Stored SQLite BLOB is invalid.");
      return value;
    },
  });
};

const sqlInteger = (column: string, alias: string): SqliteScalar<number> => Object.freeze({
  projection(qualifier = ""): string {
    const reference = sqlColumnReference(column, qualifier);
    return `typeof(${reference}) AS ${alias}StorageClass, ` +
      `CASE WHEN typeof(${reference}) = 'integer' THEN ${reference} END AS ${alias}`;
  },
  read(row: SqliteRow): number {
    if (row[`${alias}StorageClass`] !== "integer" || !Number.isSafeInteger(row[alias])) {
      throw new TypeError("Stored SQLite integer is invalid.");
    }
    return row[alias] as number;
  },
});

const storedBoolean = (value: number): boolean => {
  if (value !== 0 && value !== 1) throw new TypeError("Stored SQLite boolean is invalid.");
  return value === 1;
};

const maximumUtf8Bytes = (values: readonly string[]): number =>
  Math.max(...values.map((value) => Buffer.byteLength(value, "utf8")));

const storedChainIdBytes = 39;
const storedAddressBytes = 42;
const storedTimestampBytes = 24;

const singletonField = sqlInteger("singleton", "singleton");
const processIdField = sqlInteger("process_id", "processId");
const includedField = sqlInteger("included", "included");
const defaultsInitializedField = sqlInteger("defaults_initialized", "defaultsInitialized");
const profileIdField = boundedSqlText("profile_id", "profileId", Math.ceil(runtimeIdentifierByteLength * 4 / 3));
const ownerInstanceIdField = boundedSqlText("owner_instance_id", "ownerInstanceId", Math.ceil(runtimeIdentifierByteLength * 4 / 3));
const configurationMacField = boundedSqlText("configuration_mac", "configurationMac", Math.ceil(runtimeConfigurationMacByteLength * 4 / 3));
const ownerRevisionField = boundedSqlText("owner_revision", "ownerRevision", runtimeOwnerRevisionBytes);
const chainIdField = boundedSqlText("chain_id", "chainId", storedChainIdBytes);
const contractAddressField = boundedSqlText("contract_address", "contractAddress", storedAddressBytes);
const accountAddressField = boundedSqlText("account_address", "accountAddress", storedAddressBytes);
const tokenAddressField = boundedSqlText("token_address", "tokenAddress", storedAddressBytes);
const createdAtField = boundedSqlText("created_at", "createdAt", storedTimestampBytes);
const updatedAtField = boundedSqlText("updated_at", "updatedAt", storedTimestampBytes);
const acquiredAtField = boundedSqlText("acquired_at", "acquiredAt", storedTimestampBytes);
const actionExpiresAtField = boundedSqlText("action_expires_at", "actionExpiresAt", storedTimestampBytes);
const inspectionDigestField = boundedSqlText("inspection_digest", "inspectionDigest", 66);
const selectionInspectionDigestField = boundedSqlText("inspection_digest", "inspectionDigest", 66, true);
const selectionRevisionField = boundedSqlText("revision", "revision", Math.ceil(tokenCatalogContractLimits.selectionRevisionBytes * 4 / 3));
const sourceRevisionField = boundedSqlText("revision", "revision", Math.ceil(officialAssetSnapshotRevisionByteLength * 4 / 3));
const holdGenerationField = boundedSqlText("generation", "generation", Math.ceil(operationIdByteLength * 4 / 3));
const operationIdField = boundedSqlText("operation_id", "operationId", Math.ceil(operationIdByteLength * 4 / 3));
const reviewDigestField = boundedSqlText("review_digest", "reviewDigest", 66);
const walletKindField = boundedSqlText("kind", "kind", maximumUtf8Bytes(walletOperationKinds));
const walletInitiatedByField = boundedSqlText("initiated_by", "initiatedBy", maximumUtf8Bytes(walletInitiators));
const walletStateField = boundedSqlText("state", "state", maximumUtf8Bytes(walletOperationStates));
const connectionRevisionField = boundedSqlText("connection_revision", "connectionRevision", walletConnectionStorageLimits.revision);
const walletOperationJsonField = boundedSqlBlob("operation_json", "operationJson", persistedOperationJsonLimits.walletBytes);
const tokenKindField = boundedSqlText("kind", "kind", maximumUtf8Bytes(tokenCatalogOperationKinds));
const tokenInitiatedByField = boundedSqlText("initiated_by", "initiatedBy", maximumUtf8Bytes(tokenCatalogInitiators));
const tokenOperationJsonField = boundedSqlBlob("operation_json", "operationJson", persistedOperationJsonLimits.tokenSelectionBytes);
const inspectionResultField = boundedSqlBlob("result_bytes", "resultBytes", tokenInspectionPersistenceLimits.resultBytes);
const sourceUriField = boundedSqlText("source_uri", "sourceUri", Buffer.byteLength(officialAssetSourceDefinition.sourceUri, "utf8"));
const sourceObservedAtField = boundedSqlText("source_observed_at", "sourceObservedAt", storedTimestampBytes);
const rawResponseDigestField = boundedSqlText("raw_response_digest", "rawResponseDigest", 66);
const memberSetDigestField = boundedSqlText("member_set_digest", "memberSetDigest", 66);
const candidateListDigestField = boundedSqlText("candidate_list_digest", "candidateListDigest", 66);
const assetUidField = boundedSqlText("asset_uid", "assetUid", 66);
const assetStatusField = boundedSqlText("asset_status", "assetStatus", Math.max(...officialAssetStatusSchema.options.map(value => value.length)));
const sourceNameField = boundedSqlText("source_name", "sourceName", tokenDisplayTextLimits.utf8Bytes, true);
const sourceSymbolField = boundedSqlText("source_symbol", "sourceSymbol", tokenDisplayTextLimits.utf8Bytes, true);
const snapshotIdField = boundedSqlText("snapshot_id", "snapshotId", 71);
const transactionHashField = boundedSqlText("transaction_hash", "transactionHash", 66);
const transactionRecordField = boundedSqlText("record_json", "recordJson", receiptActivityLimits.recordUtf8Bytes);
const ledgerSelect = `SELECT ${chainIdField.projection()}, ${transactionHashField.projection()},
  ${accountAddressField.projection()}, ${transactionRecordField.projection()} FROM transaction_ledger`;

const decodeLedgerRow = (row: SqliteRow): TransactionLedgerRecord => {
  const chainId = parseEvmChainId(chainIdField.read(row));
  const account = parseEvmAccountIdentity({ chainId, address: accountAddressField.read(row) });
  const hash = parseHash32(transactionHashField.read(row));
  const text = transactionRecordField.read(row);
  const value = transactionLedgerRecordSchema.parse(JSON.parse(text) as unknown);
  if (value.account.chainId !== account.chainId || value.account.address !== account.address || value.transactionHash !== hash ||
      canonicalJsonStringify(captureCanonicalJson(value)) !== text) throw new Error("Stored transaction ledger record is inconsistent.");
  return deepFreezeValue(value);
};
const contractIdField = boundedSqlText("contract_id", "contractId", presentationSnapshotMetadataLimits.contractIdentityBytes);
const contractVersionField = boundedSqlText("contract_version", "contractVersion", presentationSnapshotMetadataLimits.contractIdentityBytes);
const inputDigestField = boundedSqlText("input_digest", "inputDigest", 64);
const resultDigestField = boundedSqlText("result_digest", "resultDigest", 64);
const resultChunkDigestsField = boundedSqlText("result_chunk_digests_json", "resultChunkDigestsJson", presentationSnapshotMetadataLimits.resultChunkDigestsBytes);
const snapshotInputField = boundedSqlBlob("input_bytes", "inputBytes", presentationSnapshotLimits.inputBytes);
const snapshotResultField = boundedSqlBlob("result_bytes", "resultBytes", presentationSnapshotLimits.resultBytes);

const walletRevisionField: SqliteScalar<string> = Object.freeze({
  projection(qualifier = ""): string {
    const column = sqlColumnReference("revision", qualifier);
    return `typeof(${column}) AS revisionStorageClass, CASE WHEN typeof(${column}) = 'integer' THEN ${column} END AS revision`;
  },
  read(row: SqliteRow): string {
    if (row["revisionStorageClass"] !== "integer" || typeof row["revision"] !== "bigint" ||
        row["revision"] < 0n || row["revision"] > walletLocalRevisionMaximum) throw new TypeError("Stored Wallet revision is invalid.");
    return parseWalletLocalRevision(row["revision"].toString());
  },
});
const smallSqlIntegers = (row: SqliteRow, excluded: readonly string[] = []): SqliteRow =>
  Object.fromEntries(Object.entries(row).map(([key, value]) => {
    if (typeof value !== "bigint" || excluded.includes(key)) return [key, value];
    if (value > BigInt(Number.MAX_SAFE_INTEGER) || value < BigInt(Number.MIN_SAFE_INTEGER)) {
      throw new TypeError("Stored SQLite scalar exceeds its numeric representation.");
    }
    return [key, Number(value)];
  }));

const walletConnectionFields = Object.freeze({
  singleton: singletonField,
  profileId: profileIdField,
  revision: walletRevisionField,
  productRecovery: boundedSqlBytes("product_recovery_json", "productRecovery", "blob", walletConnectionStorageLimits.productRecoveryJson, true),
  cleanupRecovery: boundedSqlBytes("cleanup_recovery_json", "cleanupRecovery", "blob", walletConnectionStorageLimits.cleanupRecoveryJson, true),
  status: boundedSqlText("status", "status", maximumUtf8Bytes(Object.keys(walletConnectionStatusDefinitions))),
  reason: boundedSqlText("reason", "reason", maximumUtf8Bytes(
    Object.values(walletConnectionStatusDefinitions).flatMap((definition) => [...definition.reasons]),
  ), true),
  connectionId: boundedSqlText("connection_id", "connectionId", walletConnectionStorageLimits.connectionId, true),
  expiresAt: boundedSqlText("expires_at", "expiresAt", storedTimestampBytes, true),
  sessionCount: boundedSqlText("session_count", "sessionCount", walletConnectionStorageLimits.sessionCount, true),
  updatedAt: updatedAtField,
});

export interface LocalProfile {
  readonly profileId: ProfileId;
  readonly createdAt: UtcTimestamp;
}

export interface RuntimeOwnerRecord {
  readonly profileId: ProfileId;
  readonly ownerInstanceId: OwnerInstanceId;
  readonly configurationMac: RuntimeConfigurationMac;
  readonly processId: number;
  readonly ownerRevision: RuntimeRevision;
  readonly acquiredAt: UtcTimestamp;
}

export interface RuntimeOwnerStore {
  readProfile(): LocalProfile;
  readOwner(): RuntimeOwnerRecord | undefined;
  publishOwner(
    ownerInstanceId: string,
    configurationMac: string,
    acquiredAt: UtcTimestamp,
  ): RuntimeOwnerRecord;
}

export interface ConfiguredChainStore {
  insertConfiguredChainIfAbsent(chainId: EvmChainId): void;
}

interface ProfileRow { singleton: number; profileId: string; createdAt: string }
interface OwnerRow {
  singleton: number;
  profileId: string;
  ownerInstanceId: string;
  configurationMac: string;
  processId: number;
  ownerRevision: string;
  acquiredAt: string;
}
interface PresentationSnapshotRow {
  readonly snapshotId: string;
  readonly contractId: string;
  readonly contractVersion: string;
  readonly inputBytes: Buffer;
  readonly inputDigest: string;
  readonly resultBytes: Buffer;
  readonly resultDigest: string;
  readonly resultChunkDigestsJson: string;
}
interface PresentationSnapshotMetadataRow {
  readonly snapshotId: string;
  readonly contractId: string;
  readonly contractVersion: string;
  readonly inputBytes: number;
  readonly inputDigest: string;
  readonly resultBytes: number;
  readonly resultDigest: string;
  readonly resultChunkDigestsJson: string;
  readonly chunkBytes: Buffer;
}
interface WalletRow extends WalletConnectionStorageRow {
  singleton: number;
  profileId: string;
  revision: string;
  productRecovery: Buffer | null;
  cleanupRecovery: Buffer | null;
  updatedAt: string;
}
interface WalletOperationRow {
  readonly profileId: string;
  readonly operationId: string;
  readonly kind: string;
  readonly initiatedBy: string;
  readonly reviewDigest: string;
  readonly connectionRevision: string;
  readonly state: string;
  readonly createdAt: string;
  readonly actionExpiresAt: string;
  readonly operationJson: Buffer;
}
interface TokenSelectionOperationRow {
  readonly profileId: string;
  readonly operationId: string;
  readonly kind: string;
  readonly initiatedBy: string;
  readonly reviewDigest: string;
  readonly chainId: string;
  readonly accountAddress: string;
  readonly tokenAddress: string;
  readonly operationJson: Buffer;
}
interface TokenInspectionRow {
  readonly chainId: string;
  readonly contractAddress: string;
  readonly inspectionDigest: string;
  readonly resultBytes: Buffer;
}
interface TokenInspectionSizeRow {
  readonly storageClass: unknown;
  readonly byteLength: unknown;
}
export interface TokenInspectionRetentionEntry {
  readonly chainId: string;
  readonly contractAddress: string;
  readonly inspectionDigest: string;
  readonly byteLength: number;
}
interface TokenSelectionRecordRow {
  readonly profileId: string;
  readonly chainId: string;
  readonly accountAddress: string;
  readonly tokenAddress: string;
  readonly inspectionDigest: string | null;
  readonly included: number;
  readonly revision: string;
  readonly createdAt: string;
  readonly updatedAt: string;
}
interface TokenSelectionStateRow {
  readonly profileId: string;
  readonly chainId: string;
  readonly accountAddress: string;
  readonly revision: string;
  readonly defaultsInitialized: number;
  readonly createdAt: string;
  readonly updatedAt: string;
}
interface OfficialAssetSnapshotRow {
  readonly chainId: string;
  readonly sourceUri: string;
  readonly sourceObservedAt: string;
  readonly rawResponseDigest: string;
  readonly memberSetDigest: string;
  readonly candidateListDigest: string;
  readonly revision: string;
  readonly updatedAt: string;
}
export interface AccountStorageRow {
  readonly profileId: string;
  readonly chainId: string;
  readonly accountAddress: string;
}

export interface AccountRecordKey {
  readonly profileId: ProfileId;
  readonly account: EvmAccountIdentity;
}

export const decodeAccountRecordKey = (row: AccountStorageRow): AccountRecordKey =>
  Object.freeze({
    profileId: parseProfileId(row.profileId),
    account: parseEvmAccountIdentity({ chainId: row.chainId, address: row.accountAddress }),
  });

const accountSelect = `SELECT ${profileIdField.projection()}, ${chainIdField.projection()},
  ${accountAddressField.projection()} FROM account`;

const decodeStoredAccountRecordKey = (row: SqliteRow): AccountRecordKey => decodeAccountRecordKey({
  profileId: profileIdField.read(row),
  chainId: chainIdField.read(row),
  accountAddress: accountAddressField.read(row),
});

const tokenCatalogStorageError = (error: unknown): Error => {
  if (error instanceof TokenCatalogOperationError) return error;
  const runtimeFailure = getRuntimeOperationFailure(error);
  if (runtimeFailure !== undefined && error instanceof Error && error.cause instanceof StoredRowReadError) {
    return new TokenCatalogOperationError(runtimeFailure.error.code, {cause: error.cause});
  }
  if (runtimeFailure !== undefined) return new TokenCatalogOperationError(
    runtimeFailure.error.code === "runtime_busy" ? "runtime_state_unavailable" : runtimeFailure.error.code,
  );
  const normalized = storageError(error);
  return new TokenCatalogOperationError(
    getRuntimeOperationFailure(normalized)?.error.code ?? "runtime_state_unavailable",
  );
};

const decodeInspectionRow = (raw: SqliteRow): TokenInspectionSuccess => {
  const row: TokenInspectionRow = {
    chainId: chainIdField.read(raw),
    contractAddress: contractAddressField.read(raw),
    inspectionDigest: inspectionDigestField.read(raw),
    resultBytes: inspectionResultField.read(raw),
  };
  const identity = parseEvmContractIdentity({
    chainId: row.chainId,
    contractAddress: row.contractAddress,
  });
  if (!Buffer.isBuffer(row.resultBytes)) {
    throw new Error("Stored token inspection bytes are invalid.");
  }
  const text = decodeStoredUtf8(row.resultBytes);
  const parsedJson = JSON.parse(text) as unknown;
  const { result: inspection, digest } = parseTokenInspectionWithDigest(parsedJson);
  if (
    canonicalJsonStringify(inspection as unknown as CanonicalJson) !== text ||
    inspection.data.asset.chainId !== identity.chainId ||
    inspection.data.asset.address !== identity.contractAddress ||
    digest !== row.inspectionDigest
  ) throw new Error("Stored token inspection is invalid.");
  return inspection;
};

const tokenInspectionRetentionIdentity = (
  entry: Pick<TokenInspectionRetentionEntry, "chainId" | "contractAddress" | "inspectionDigest">,
): string => `${entry.chainId}\0${entry.contractAddress}\0${entry.inspectionDigest}`;

const admitTokenInspectionRetentionEntry = (
  entry: TokenInspectionRetentionEntry,
): TokenInspectionRetentionEntry => {
  const identity = parseEvmContractIdentity({
    chainId: entry.chainId,
    contractAddress: entry.contractAddress,
  });
  const inspectionDigest = parseHash32(entry.inspectionDigest);
  if (
    !Number.isSafeInteger(entry.byteLength) ||
    entry.byteLength < 2 ||
    entry.byteLength > tokenInspectionPersistenceLimits.resultBytes
  ) throw new TypeError("Token inspection retention row is invalid.");
  return Object.freeze({
    chainId: identity.chainId,
    contractAddress: identity.contractAddress,
    inspectionDigest,
    byteLength: entry.byteLength,
  });
};

const compareTokenInspectionRetentionEntries = (
  left: TokenInspectionRetentionEntry,
  right: TokenInspectionRetentionEntry,
): number => compareCodePointSequences(left.chainId, right.chainId) ||
  compareCodePointSequences(left.contractAddress, right.contractAddress) ||
  compareCodePointSequences(left.inspectionDigest, right.inspectionDigest);

export const selectTokenInspectionRetentionVictims = (
  entriesInput: readonly TokenInspectionRetentionEntry[],
  candidateInput: TokenInspectionRetentionEntry,
): readonly TokenInspectionRetentionEntry[] => {
  const entries = entriesInput.map(admitTokenInspectionRetentionEntry);
  const candidate = admitTokenInspectionRetentionEntry(candidateInput);
  if (entries.length > tokenInspectionPersistenceLimits.rows) {
    throw new TypeError("Token inspection retention row count is invalid.");
  }
  const identities = new Set<string>();
  let aggregateResultBytes = 0;
  for (const entry of entries) {
    const identity = tokenInspectionRetentionIdentity(entry);
    if (identities.has(identity)) {
      throw new TypeError("Token inspection retention identity is duplicated.");
    }
    identities.add(identity);
    aggregateResultBytes += entry.byteLength;
    if (
      !Number.isSafeInteger(aggregateResultBytes) ||
      aggregateResultBytes > tokenInspectionPersistenceLimits.aggregateResultBytes
    ) throw new TypeError("Token inspection retention bytes are invalid.");
  }
  const candidateIdentity = tokenInspectionRetentionIdentity(candidate);
  if (identities.has(candidateIdentity)) {
    const existing = entries.find((entry) =>
      tokenInspectionRetentionIdentity(entry) === candidateIdentity);
    if (existing?.byteLength !== candidate.byteLength) {
      throw new TypeError("Token inspection retention identity is inconsistent.");
    }
    return Object.freeze([]);
  }
  let retainedRows = entries.length + 1;
  let retainedResultBytes = aggregateResultBytes + candidate.byteLength;
  const victims: TokenInspectionRetentionEntry[] = [];
  for (const entry of [...entries].sort(compareTokenInspectionRetentionEntries)) {
    if (
      retainedRows <= tokenInspectionPersistenceLimits.rows &&
      retainedResultBytes <= tokenInspectionPersistenceLimits.aggregateResultBytes
    ) break;
    victims.push(entry);
    retainedRows -= 1;
    retainedResultBytes -= entry.byteLength;
  }
  if (
    retainedRows > tokenInspectionPersistenceLimits.rows ||
    retainedResultBytes > tokenInspectionPersistenceLimits.aggregateResultBytes
  ) throw new TypeError("Token inspection retention cannot admit the candidate.");
  return Object.freeze(victims);
};

const readTokenInspectionRetentionEntries = (
  database: Database.Database,
): readonly TokenInspectionRetentionEntry[] => {
  const rows = database.prepare(`SELECT ${chainIdField.projection()},
    ${contractAddressField.projection()}, ${inspectionDigestField.projection()},
    typeof(result_bytes) AS storageClass, octet_length(result_bytes) AS byteLength
    FROM token_contract_inspection LIMIT ?`).all(
      tokenInspectionPersistenceLimits.rows + 1,
    ) as SqliteRow[];
  if (rows.length > tokenInspectionPersistenceLimits.rows) {
    throw new Error("Stored token inspection row count is invalid.");
  }
  return Object.freeze(rows.map((row) => {
    if (row["storageClass"] !== "blob") {
      throw new Error("Stored token inspection row size is invalid.");
    }
    return admitTokenInspectionRetentionEntry({
      chainId: chainIdField.read(row),
      contractAddress: contractAddressField.read(row),
      inspectionDigest: inspectionDigestField.read(row),
      byteLength: row["byteLength"] as number,
    });
  }));
};

const walletOperationSelect = `SELECT ${profileIdField.projection()},
  ${operationIdField.projection()},
  ${walletKindField.projection()},
  ${walletInitiatedByField.projection()},
  ${reviewDigestField.projection()},
  ${connectionRevisionField.projection()},
  ${walletStateField.projection()},
  ${createdAtField.projection()},
  ${actionExpiresAtField.projection()},
  ${walletOperationJsonField.projection()}
  FROM wallet_operation`;

const tokenSelectionOperationSelect = `SELECT ${profileIdField.projection()},
  ${operationIdField.projection()},
  ${tokenKindField.projection()},
  ${tokenInitiatedByField.projection()},
  ${reviewDigestField.projection()},
  ${chainIdField.projection()},
  ${accountAddressField.projection()},
  ${tokenAddressField.projection()},
  ${tokenOperationJsonField.projection()}
  FROM token_selection_operation`;

const decodeWalletOperationRow = (
  raw: SqliteRow,
  expectedProfileId?: ProfileId,
): WalletManagementOperation => {
  const row: WalletOperationRow = {
    profileId: profileIdField.read(raw),
    operationId: operationIdField.read(raw),
    kind: walletKindField.read(raw),
    initiatedBy: walletInitiatedByField.read(raw),
    reviewDigest: reviewDigestField.read(raw),
    connectionRevision: connectionRevisionField.read(raw),
    state: walletStateField.read(raw),
    createdAt: createdAtField.read(raw),
    actionExpiresAt: actionExpiresAtField.read(raw),
    operationJson: walletOperationJsonField.read(raw),
  };
  const profileId = parseProfileId(row.profileId);
  if (expectedProfileId !== undefined && profileId !== expectedProfileId) {
    throw new Error("Stored wallet operation profile is invalid.");
  }
  if (!Buffer.isBuffer(row.operationJson)) {
    throw new Error("Stored wallet operation bytes are invalid.");
  }
  const text = decodeStoredUtf8(row.operationJson);
  const operation = parseWalletManagementOperation(JSON.parse(text) as unknown);
  if (
    canonicalJsonStringify(operation as unknown as CanonicalJson) !== text ||
    operation.operationId !== row.operationId ||
    operation.kind !== row.kind ||
    operation.initiatedBy !== row.initiatedBy ||
    operation.review.reviewDigest !== row.reviewDigest ||
    operation.review.precondition.connectionRevision !== row.connectionRevision ||
    operation.state !== row.state ||
    operation.review.createdAt !== row.createdAt ||
    operation.review.actionExpiresAt !== row.actionExpiresAt
  ) throw new Error("Stored wallet operation does not match its indexed identity.");
  return operation;
};

const decodeTokenSelectionOperationRow = (
  raw: SqliteRow,
  expectedProfileId?: ProfileId,
): TokenCatalogOperation => {
  const row: TokenSelectionOperationRow = {
    profileId: profileIdField.read(raw),
    operationId: operationIdField.read(raw),
    kind: tokenKindField.read(raw),
    initiatedBy: tokenInitiatedByField.read(raw),
    reviewDigest: reviewDigestField.read(raw),
    chainId: chainIdField.read(raw),
    accountAddress: accountAddressField.read(raw),
    tokenAddress: tokenAddressField.read(raw),
    operationJson: tokenOperationJsonField.read(raw),
  };
  const profileId = parseProfileId(row.profileId);
  if (expectedProfileId !== undefined && profileId !== expectedProfileId) {
    throw new Error("Stored token selection operation profile is invalid.");
  }
  if (!Buffer.isBuffer(row.operationJson)) {
    throw new Error("Stored token selection operation bytes are invalid.");
  }
  const text = decodeStoredUtf8(row.operationJson);
  const operation = parseTokenCatalogOperation(JSON.parse(text) as unknown);
  if (
    canonicalJsonStringify(operation as unknown as CanonicalJson) !== text ||
    operation.operationId !== row.operationId ||
    operation.kind !== row.kind ||
    operation.initiatedBy !== row.initiatedBy ||
    operation.review.reviewDigest !== row.reviewDigest ||
    operation.review.target.account.chainId !== row.chainId ||
    operation.review.target.account.address !== row.accountAddress ||
    operation.review.target.asset.address !== row.tokenAddress
  ) throw new Error("Stored token selection operation does not match its indexed identity.");
  return operation;
};

interface TokenSelectionStorageRecord {
  readonly selection: TokenSelection;
  readonly inspectionDigest: ReturnType<typeof parseHash32> | null;
}

const decodeTokenSelectionStorageRow = (
  raw: SqliteRow,
  expectedProfileId?: ProfileId,
): TokenSelectionStorageRecord => {
  const row: TokenSelectionRecordRow = {
    profileId: profileIdField.read(raw),
    chainId: chainIdField.read(raw),
    accountAddress: accountAddressField.read(raw),
    tokenAddress: tokenAddressField.read(raw),
    inspectionDigest: selectionInspectionDigestField.read(raw),
    included: includedField.read(raw),
    revision: selectionRevisionField.read(raw),
    createdAt: createdAtField.read(raw),
    updatedAt: updatedAtField.read(raw),
  };
  const profileId = parseProfileId(row.profileId);
  if (expectedProfileId !== undefined && profileId !== expectedProfileId) {
    throw new Error("Stored token selection profile is invalid.");
  }
  const account = parseEvmAccountIdentity({ chainId: row.chainId, address: row.accountAddress });
  const asset = erc20AssetIdentitySchema.parse({
    kind: "erc20",
    chainId: row.chainId,
    address: row.tokenAddress,
  });
  const selection = tokenSelectionSchema.parse({
    account,
    asset,
    included: storedBoolean(row.included),
    revision: tokenSelectionRevisionSchema.parse(row["revision"]),
    createdAt: parseUtcTimestamp(row.createdAt),
    updatedAt: parseUtcTimestamp(row.updatedAt),
  });
  const inspectionDigest = row.inspectionDigest === null
    ? null
    : parseHash32(row.inspectionDigest);
  return Object.freeze({ selection, inspectionDigest });
};

const decodeTokenSelectionRecordRow = (
  row: SqliteRow,
  expectedProfileId?: ProfileId,
): TokenSelection => decodeTokenSelectionStorageRow(row, expectedProfileId).selection;

const decodeTokenSelectionStateRow = (
  raw: SqliteRow,
  expectedProfileId?: ProfileId,
): TokenSelectionState => {
  const row: TokenSelectionStateRow = {
    profileId: profileIdField.read(raw),
    chainId: chainIdField.read(raw),
    accountAddress: accountAddressField.read(raw),
    revision: selectionRevisionField.read(raw),
    defaultsInitialized: defaultsInitializedField.read(raw),
    createdAt: createdAtField.read(raw),
    updatedAt: updatedAtField.read(raw),
  };
  const profileId = parseProfileId(row.profileId);
  if (expectedProfileId !== undefined && profileId !== expectedProfileId) {
    throw new Error("Stored token selection state profile is invalid.");
  }
  return tokenSelectionStateSchema.parse({
    account: parseEvmAccountIdentity({ chainId: row.chainId, address: row.accountAddress }),
    revision: tokenSelectionSetRevisionSchema.parse(row["revision"]),
    defaultsInitialized: storedBoolean(row.defaultsInitialized),
    createdAt: parseUtcTimestamp(row.createdAt),
    updatedAt: parseUtcTimestamp(row.updatedAt),
  });
};

const decodeOfficialAssetMemberRow = (raw: SqliteRow): OfficialAssetSourceMember => {
  parseEvmChainId(chainIdField.read(raw));
  const sourceName = sourceNameField.read(raw);
  const sourceSymbol = sourceSymbolField.read(raw);
  return assertOfficialAssetSourceMember({
    status: officialAssetStatusSchema.parse(assetStatusField.read(raw)),
    assetUid: assetUidField.read(raw) as never,
    contractAddress: contractAddressField.read(raw) as never,
    ...(sourceName === null ? {} : { sourceName }),
    ...(sourceSymbol === null ? {} : { sourceSymbol }),
  });
};

const sqliteContentionCodes: ReadonlySet<string> = new Set([
  "SQLITE_BUSY",
  "SQLITE_BUSY_RECOVERY",
  "SQLITE_BUSY_SNAPSHOT",
  "SQLITE_BUSY_TIMEOUT",
  "SQLITE_LOCKED",
  "SQLITE_LOCKED_SHAREDCACHE",
  "SQLITE_LOCKED_VTAB",
]);

const storageError = (error: unknown): Error => {
  const resetRequired = getRuntimeStateResetRequiredError(error);
  if (resetRequired !== undefined) return resetRequired;
  if (error instanceof RuntimeOperationError) return error;
  if (error instanceof CardError && (error.failure.error.code === "state_conflict" || error.failure.error.code === "invalid_input")) {
    return new RuntimeOperationError(error.failure.error.code);
  }
  if (error instanceof Error && "code" in error && sqliteContentionCodes.has(String(error.code))) {
    return new RuntimeOperationError("runtime_busy");
  }
  return new RuntimeOperationError("runtime_state_unavailable");
};

// Only a returned row is decoded here. Profile and file-lease checks surround
// this read and cannot be mistaken for a missing or unreadable detail.
const readExactStoredRow = <T>(select: () => SqliteRow[], decode: (row: SqliteRow) => T): T | null => {
  let rows: SqliteRow[];
  try { rows = select(); }
  catch (error) {
    const code = error instanceof Error && "code" in error ? String(error.code) : "";
    const busy = sqliteContentionCodes.has(code);
    if (busy || /^SQLITE_IOERR(?:_|$)/u.test(code)) {
      const failure = busy ? "runtime_busy" : "runtime_state_unavailable";
      throw new RuntimeOperationError(failure, {cause: new StoredRowReadError("unavailable")});
    }
    throw error;
  }
  if (rows.length === 0) return null;
  try {
    if (rows.length !== 1 || rows[0] === undefined) throw new TypeError("Stored identity is not unique.");
    return decode(rows[0]);
  } catch {
    throw new RuntimeOperationError("runtime_state_unavailable", {cause: new StoredRowReadError("inconsistent")});
  }
};

const exclusive = <Result>(database: Database.Database, operation: () => Result): Result => {
  database.exec("BEGIN EXCLUSIVE");
  try {
    const result = operation();
    database.exec("COMMIT");
    return result;
  } catch (error) {
    try { database.exec("ROLLBACK"); } catch { /* Preserve the original failure. */ }
    throw error;
  }
};

const sha256Pattern = /^[0-9a-f]{64}$/u;

const presentationAvailable = <Value>(value: Value): PresentationSnapshotResult<Value> =>
  Object.freeze({ status: "available", value });

const presentationUnavailable = <Value>(
  reason: PresentationSnapshotUnavailableReason,
): PresentationSnapshotResult<Value> => Object.freeze({ status: "unavailable", reason });

const canonicalBytes = (value: CanonicalJson): Buffer =>
  Buffer.from(canonicalJsonStringify(value), "utf8");

const presentationResultChunkDigests = (bytes: Uint8Array): readonly string[] => Object.freeze(
  Array.from(
    { length: Math.ceil(bytes.length / presentationSnapshotLimits.resultChunkBytes) },
    (_, index) => sha256Bytes(bytes.slice(
      index * presentationSnapshotLimits.resultChunkBytes,
      Math.min((index + 1) * presentationSnapshotLimits.resultChunkBytes, bytes.length),
    )),
  ),
);

const encodePresentationResultChunkDigests = (bytes: Uint8Array): string =>
  canonicalJsonStringify(captureCanonicalJson(presentationResultChunkDigests(bytes)));

const decodePresentationResultChunkDigests = (
  value: unknown,
  expectedCount: number,
): readonly string[] => {
  if (typeof value !== "string") throw new TypeError("Stored chunk digests are invalid.");
  const captured = captureCanonicalJson(JSON.parse(value) as unknown);
  if (
    !Array.isArray(captured) || captured.length !== expectedCount ||
    captured.some((digest) => typeof digest !== "string" || !sha256Pattern.test(digest)) ||
    canonicalJsonStringify(captured) !== value
  ) throw new TypeError("Stored chunk digests are invalid.");
  return Object.freeze([...captured] as string[]);
};

const admitCanonicalBytes = (value: Buffer): CanonicalJson => {
  const text = decodeStoredUtf8(value);
  const admitted = captureCanonicalJson(JSON.parse(text) as unknown);
  if (canonicalJsonStringify(admitted) !== text) {
    throw new TypeError("Stored presentation JSON is not canonical.");
  }
  return admitted;
};

const snapshotSelect = `SELECT ${snapshotIdField.projection()},
  ${contractIdField.projection()},
  ${contractVersionField.projection()},
  ${snapshotInputField.projection()},
  ${inputDigestField.projection()},
  ${snapshotResultField.projection()},
  ${resultDigestField.projection()},
  ${resultChunkDigestsField.projection()}
  FROM presentation_snapshot`;

const decodePresentationSnapshotRow = (raw: SqliteRow): PresentationSnapshotRecord => {
  const row: PresentationSnapshotRow = {
    snapshotId: snapshotIdField.read(raw),
    contractId: contractIdField.read(raw),
    contractVersion: contractVersionField.read(raw),
    inputBytes: snapshotInputField.read(raw),
    inputDigest: inputDigestField.read(raw),
    resultBytes: snapshotResultField.read(raw),
    resultDigest: resultDigestField.read(raw),
    resultChunkDigestsJson: resultChunkDigestsField.read(raw),
  };
  if (!Buffer.isBuffer(row.inputBytes) || !Buffer.isBuffer(row.resultBytes)) {
    throw new TypeError("Stored presentation snapshot bytes are invalid.");
  }
  const identity = parsePresentationContractIdentity(row.contractId, row.contractVersion);
  if (
    row.inputBytes.length < 1 || row.inputBytes.length > presentationSnapshotLimits.inputBytes ||
    row.resultBytes.length < 1 || row.resultBytes.length > presentationSnapshotLimits.resultBytes
  ) throw new TypeError("Stored presentation snapshot size is invalid.");
  admitCanonicalBytes(row.inputBytes);
  admitCanonicalBytes(row.resultBytes);
  const inputDigest = sha256Bytes(row.inputBytes);
  const resultDigest = sha256Bytes(row.resultBytes);
  const chunkDigests = decodePresentationResultChunkDigests(
    row.resultChunkDigestsJson,
    Math.ceil(row.resultBytes.length / presentationSnapshotLimits.resultChunkBytes),
  );
  if (inputDigest !== row.inputDigest || resultDigest !== row.resultDigest) {
    throw new TypeError("Stored presentation snapshot digest is invalid.");
  }
  if (
    canonicalJsonStringify(captureCanonicalJson(chunkDigests)) !==
      encodePresentationResultChunkDigests(row.resultBytes)
  ) throw new TypeError("Stored presentation snapshot chunk digests are invalid.");
  const snapshotId = presentationSnapshotIdentity({
    ...identity,
    inputBytes: row.inputBytes.length,
    inputDigest,
    resultBytes: row.resultBytes.length,
    resultDigest,
  });
  if (snapshotId !== row.snapshotId || !presentationSnapshotIdPattern.test(row.snapshotId)) {
    throw new TypeError("Stored presentation snapshot identity is invalid.");
  }
  return Object.freeze({
    snapshotId,
    ...identity,
    inputBytes: Uint8Array.from(row.inputBytes),
    inputDigest,
    resultBytes: Uint8Array.from(row.resultBytes),
    resultDigest,
  });
};

const samePresentationSnapshot = (
  left: PresentationSnapshotRecord,
  right: PresentationSnapshotRecord,
): boolean => left.snapshotId === right.snapshotId &&
  left.contractId === right.contractId && left.contractVersion === right.contractVersion &&
  left.inputDigest === right.inputDigest && left.resultDigest === right.resultDigest &&
  Buffer.compare(Buffer.from(left.inputBytes), Buffer.from(right.inputBytes)) === 0 &&
  Buffer.compare(Buffer.from(left.resultBytes), Buffer.from(right.resultBytes)) === 0;

const configureConnection = (database: Database.Database): void => {
  database.pragma("foreign_keys = ON");
  if (database.pragma("foreign_keys", { simple: true }) !== 1) throw new Error("SQLite foreign keys are unavailable.");
  database.pragma(`busy_timeout = ${sqliteOperationalLimits.busyTimeoutMilliseconds}`);
  if (database.pragma("busy_timeout", { simple: true }) !== sqliteOperationalLimits.busyTimeoutMilliseconds) throw new Error("SQLite busy timeout is unavailable.");
};

const assertExistingWalMode = (database: Database.Database): void => {
  if (database.pragma("journal_mode", { simple: true }) !== "wal") {
    throw new Error("Existing SQLite state is not in WAL mode.");
  }
};

const configureFreshDatabase = (database: Database.Database): void => {
  configureConnection(database);
  if (database.pragma("journal_mode = WAL", { simple: true }) !== "wal") {
    throw new Error("SQLite WAL mode is unavailable.");
  }
};

const configureExistingDatabase = (database: Database.Database): void => {
  configureConnection(database);
  assertExistingWalMode(database);
};

const profileFromRow = (raw: SqliteRow): LocalProfile => {
  const row: ProfileRow = {
    singleton: singletonField.read(raw),
    profileId: profileIdField.read(raw),
    createdAt: createdAtField.read(raw),
  };
  if (row.singleton !== 1) throw new Error("Local profile singleton is invalid.");
  return Object.freeze({
    profileId: parseProfileId(row.profileId),
    createdAt: parseUtcTimestamp(row.createdAt),
  });
};

const ownerFromRow = (raw: SqliteRow, profile: LocalProfile): RuntimeOwnerRecord => {
  const row: OwnerRow = {
    singleton: singletonField.read(raw),
    profileId: profileIdField.read(raw),
    ownerInstanceId: ownerInstanceIdField.read(raw),
    configurationMac: configurationMacField.read(raw),
    processId: processIdField.read(raw),
    ownerRevision: ownerRevisionField.read(raw),
    acquiredAt: acquiredAtField.read(raw),
  };
  if (
    row.singleton !== 1 ||
    row.profileId !== profile.profileId ||
    !Number.isSafeInteger(row.processId) ||
    row.processId <= 0
  ) throw new Error("Runtime owner projection is invalid.");
  return Object.freeze({
    profileId: profile.profileId,
    ownerInstanceId: parseOwnerInstanceId(row.ownerInstanceId),
    configurationMac: parseRuntimeConfigurationMac(row.configurationMac),
    processId: row.processId,
    ownerRevision: parseRuntimeRevision(row.ownerRevision),
    acquiredAt: parseUtcTimestamp(row.acquiredAt),
  });
};

const walletFromRow = (row: WalletRow, profile: LocalProfile, namespaces: readonly WalletNamespace[], revalidationSourceIds: readonly string[]): WalletConnectionRecord => {
  const productRecovery = row.productRecovery === null ? null : deepFreezeValue(walletProductRecoverySchema.parse(admitCanonicalBytes(row.productRecovery)));
  const cleanupRecovery = row.cleanupRecovery === null ? null : deepFreezeValue(walletCleanupRecoverySchema.parse(admitCanonicalBytes(row.cleanupRecovery)));
  if (
    row.singleton !== 1 ||
    row.profileId !== profile.profileId ||
    (row.status === "connected" && (productRecovery !== null || cleanupRecovery !== null || revalidationSourceIds.includes(row.connectionId!)))
  ) {
    throw new Error("Wallet connection singleton is invalid.");
  }
  const updatedAt = parseUtcTimestamp(row.updatedAt);
  return Object.freeze({
    revision: parseWalletLocalRevision(row["revision"]),
    revalidationSourceIds,
    connection: parseCapabilityDataAt(
      walletConnectionCapability,
      row.status === "connected" ? { ...decodeWalletConnectionStorage(row) as object, namespaces } : decodeWalletConnectionStorage(row),
      updatedAt,
    ),
    productRecovery,
    cleanupRecovery,
    updatedAt,
  });
};

const readProfileRaw = (database: Database.Database): LocalProfile => {
  const rows = database.prepare(`SELECT ${singletonField.projection()}, ${profileIdField.projection()}, ${createdAtField.projection()}
    FROM local_profile ORDER BY singleton LIMIT 2`).all() as SqliteRow[];
  if (rows.length !== 1 || rows[0] === undefined) throw new Error("Local profile is unavailable.");
  return profileFromRow(rows[0]);
};

const readOwnerRaw = (database: Database.Database): RuntimeOwnerRecord | undefined => {
  const rows = database.prepare(`SELECT ${singletonField.projection()}, ${profileIdField.projection()},
    ${ownerInstanceIdField.projection()}, ${configurationMacField.projection()},
    ${processIdField.projection()}, ${ownerRevisionField.projection()}, ${acquiredAtField.projection()}
    FROM runtime_owner ORDER BY singleton LIMIT 2`).all() as SqliteRow[];
  if (rows.length > 1) throw new Error("Runtime owner projection is invalid.");
  return rows[0] === undefined ? undefined : ownerFromRow(rows[0], readProfileRaw(database));
};

const walletNamespaceFields = Object.freeze({
  key: boundedSqlText("namespace_key", "key", walletConnectionStorageLimits.namespaceKey),
  methods: boundedSqlText("methods_json", "methods", walletConnectionStorageLimits.approvedMethodsJson),
  events: boundedSqlText("events_json", "events", walletConnectionStorageLimits.approvedEventsJson),
  chains: boundedSqlText("chains_json", "chains", walletConnectionStorageLimits.chainsJson, true),
});
const walletMemberFields = Object.freeze({
  account: boundedSqlText("account_id", "account", walletConnectionStorageLimits.account),
  profile: profileIdField,
  chain: boundedSqlText("native_chain_id", "nativeChain", storedChainIdBytes, true),
  address: boundedSqlText("native_address", "nativeAddress", storedAddressBytes, true),
});
const canonicalStoredArray = (text: string): string[] => {
  const value: unknown = JSON.parse(text);
  if (!Array.isArray(value) || canonicalJsonStringify(captureCanonicalJson(value)) !== text) {
    throw new TypeError("Stored Wallet namespace array is invalid.");
  }
  return value as string[];
};
const storedProductChains = (database: Database.Database): EvmChainId[] => {
  const exists = database.prepare("SELECT 1 FROM chain WHERE chain_id = ?");
  return productChainIds.filter(chainId => exists.get(chainId) !== undefined);
};
const readWalletNamespacesRaw = (database: Database.Database, profileId: string): readonly WalletNamespace[] => {
  const fields = walletNamespaceFields;
  const supported: readonly string[] = storedProductChains(database);
  const rows = database.prepare(`SELECT ${Object.values(fields).map((field) => field.projection()).join(", ")}
    FROM wallet_namespace ORDER BY namespace_key LIMIT ?`).all(walletConnectionLimits.namespaces + 1) as SqliteRow[];
  if (rows.length > walletConnectionLimits.namespaces) throw new TypeError("Stored Wallet namespace count is invalid.");
  return Object.freeze(walletNamespacesSchema.parse(rows.map((row) => {
    const key = fields.key.read(row);
    const members = database.prepare(`SELECT ${Object.values(walletMemberFields).map((field) => field.projection()).join(", ")}
      FROM wallet_namespace_account WHERE namespace_key = ? ORDER BY account_id LIMIT ?`)
      .all(key, walletConnectionLimits.accounts + 1) as SqliteRow[];
    if (members.length > walletConnectionLimits.accounts) throw new TypeError("Stored Wallet account count is invalid.");
    const accounts = members.map((member) => {
      const account = walletMemberFields.account.read(member);
      const chain = walletMemberFields.chain.read(member);
      const address = walletMemberFields.address.read(member);
      if (walletMemberFields.profile.read(member) !== profileId ||
          (chain === null
            ? address !== null || (supported.includes(productChainId) && walletAccountChain(account) === productChainId)
            : !supported.includes(chain) || `${chain}:${address}` !== account)) throw new TypeError("Stored Wallet membership is inconsistent.");
      return account;
    });
    const chains = fields.chains.read(row);
    return { key, accounts, methods: canonicalStoredArray(fields.methods.read(row)), events: canonicalStoredArray(fields.events.read(row)),
      ...(chains === null ? {} : { chains: canonicalStoredArray(chains) }) };
  })));
};
const readWalletRecoveryOperationRaw = (
  database: Database.Database, profileId: string, operationId: string,
): WalletManagementOperation => {
  const rows = database.prepare(`${walletOperationSelect}
    WHERE profile_id = ? AND operation_id = ? LIMIT 2`).all(profileId, operationId) as SqliteRow[];
  if (rows.length !== 1 || rows[0] === undefined) throw new Error("Stored Wallet recovery operation is unavailable.");
  return decodeWalletOperationRow(rows[0], parseProfileId(profileId));
};
const readWalletRaw = (database: Database.Database): WalletConnectionRecord => database.transaction(() => {
  const rows = database.prepare(`SELECT ${Object.values(walletConnectionFields)
    .map((field) => field.projection()).join(", ")}
    FROM current_wallet_connection ORDER BY singleton LIMIT 2`).safeIntegers(true).all() as SqliteRow[];
  if (rows.length !== 1 || rows[0] === undefined) throw new Error("Wallet connection projection is unavailable.");
  const raw = smallSqlIntegers(rows[0], ["revision"]);
  const fields = walletConnectionFields;
  const row: WalletRow = {
    singleton: fields.singleton.read(raw), profileId: fields.profileId.read(raw),
    revision: fields.revision.read(raw), productRecovery: fields.productRecovery.read(raw), cleanupRecovery: fields.cleanupRecovery.read(raw),
    status: fields.status.read(raw), reason: fields.reason.read(raw), connectionId: fields.connectionId.read(raw),
    expiresAt: fields.expiresAt.read(raw), sessionCount: fields.sessionCount.read(raw), updatedAt: fields.updatedAt.read(raw),
  };
  const sourceField = boundedSqlText("source_id", "sourceId", walletConnectionStorageLimits.connectionId);
  const sourceRows = database.prepare(`SELECT ${sourceField.projection()} FROM wallet_revalidation_source ORDER BY source_id LIMIT ?`)
    .all(walletSdkCollectionLimit + 1) as SqliteRow[];
  if (sourceRows.length > walletSdkCollectionLimit) throw new TypeError("Stored Wallet revalidation set is excessive.");
  const sources = Object.freeze(sourceRows.map((source) => walletConnectionIdSchema.parse(sourceField.read(source))));
  const namespaces = readWalletNamespacesRaw(database, row.profileId);
  if (row.status !== "connected" && namespaces.length !== 0) throw new TypeError("An inactive Wallet has retained current namespaces.");
  const record = walletFromRow(row, readProfileRaw(database), namespaces, sources);
  if (record.productRecovery?.operationId !== undefined && record.productRecovery.operationId !== null) {
    readWalletRecoveryOperationRaw(database, row.profileId, record.productRecovery.operationId);
  }
  if (record.cleanupRecovery?.kind === "management") {
    readWalletRecoveryOperationRaw(database, row.profileId, record.cleanupRecovery.operationId);
  }
  return record;
}).deferred();

const readWalletPreferenceRaw = (database: Database.Database, chainIdInput: EvmChainId): WalletAccountPreference => {
    const { chainId } = walletAccountSelectionInputSchema.parse({ chainId: chainIdInput });
    if (!productChainIds.includes(chainId)) throw new RuntimeOperationError("invalid_input");
    const profile = readProfileRaw(database);
    const connectionField = boundedSqlText("connection_id", "connectionId", walletConnectionStorageLimits.connectionId, true);
    const addressField = boundedSqlText("account_address", "address", storedAddressBytes, true);
    const rows = database.prepare(`SELECT ${connectionField.projection()}, ${addressField.projection()},
      typeof(selection_revision) AS revisionStorageClass,
      CASE WHEN typeof(selection_revision) = 'integer' THEN selection_revision END AS revision
      FROM wallet_account_preference WHERE profile_id = ? AND chain_id = ? LIMIT 2`)
      .safeIntegers(true).all(profile.profileId, chainId) as SqliteRow[];
    if (rows.length === 0) return Object.freeze({ connectionId: null, chainId, account: null, selectionRevision: parseWalletLocalRevision("0") });
    if (rows.length !== 1 || rows[0] === undefined) throw new TypeError("Wallet preference identity is invalid.");
    const row = smallSqlIntegers(rows[0], ["revision"]);
    const connection = connectionField.read(row);
    const address = addressField.read(row);
    if (address !== null && connection === null) throw new TypeError("Wallet preference source is missing.");
    return Object.freeze({ connectionId: connection === null ? null : walletConnectionIdSchema.parse(connection), chainId,
      account: address === null ? null : parseEvmAccountIdentity({ chainId, address }), selectionRevision: walletRevisionField.read(row) as UnsignedDecimal });
};

const tokenSelectionRecordSelect = `SELECT ${profileIdField.projection("r")},
  ${chainIdField.projection("r")},
  ${accountAddressField.projection("r")},
  ${tokenAddressField.projection("r")},
  ${selectionInspectionDigestField.projection("r")},
  ${includedField.projection("r")},
  ${selectionRevisionField.projection("r")},
  ${createdAtField.projection("r")},
  ${updatedAtField.projection("r")}
  FROM account_token_selection AS r`;

const tokenSelectionStateSelect = `SELECT ${profileIdField.projection()},
  ${chainIdField.projection()},
  ${accountAddressField.projection()},
  ${selectionRevisionField.projection()},
  ${defaultsInitializedField.projection()},
  ${createdAtField.projection()},
  ${updatedAtField.projection()}
  FROM account_token_selection_state`;

const tokenInspectionSelect = `SELECT ${chainIdField.projection()},
  ${contractAddressField.projection()},
  ${inspectionDigestField.projection()},
  ${inspectionResultField.projection()}
  FROM token_contract_inspection`;

const readOfficialAssetSnapshotRaw = (
  database: Database.Database, requireCurrent = false,
): CommittedOfficialAssetSnapshot | undefined => database.transaction(() => {
  const rows = database.prepare(`SELECT ${chainIdField.projection()},
    ${sourceUriField.projection()}, ${sourceObservedAtField.projection()},
    ${rawResponseDigestField.projection()}, ${memberSetDigestField.projection()},
    ${candidateListDigestField.projection()}, ${sourceRevisionField.projection()},
    CASE WHEN typeof(refresh_failed) = 'integer' THEN refresh_failed END AS refreshFailed,
    ${updatedAtField.projection()} FROM robinhood_asset_snapshot ORDER BY chain_id LIMIT 2`)
    .all() as SqliteRow[];
  if (rows.length > 1) throw new Error("Official asset snapshot identity is not unique.");
  const raw = rows[0];
  if (raw === undefined) return undefined;
  if (raw["refreshFailed"] !== 0 && raw["refreshFailed"] !== 1) throw new Error("Stored official refresh status is invalid.");
  if (requireCurrent && raw["refreshFailed"] === 1) return undefined;
  const row: OfficialAssetSnapshotRow = {
    chainId: chainIdField.read(raw),
    sourceUri: sourceUriField.read(raw),
    sourceObservedAt: sourceObservedAtField.read(raw),
    rawResponseDigest: rawResponseDigestField.read(raw),
    memberSetDigest: memberSetDigestField.read(raw),
    candidateListDigest: candidateListDigestField.read(raw),
    revision: sourceRevisionField.read(raw),
    updatedAt: updatedAtField.read(raw),
  };
  const members = database.prepare(`SELECT ${chainIdField.projection()},
    ${contractAddressField.projection()}, ${assetUidField.projection()},
    ${assetStatusField.projection()}, ${sourceNameField.projection()}, ${sourceSymbolField.projection()} FROM robinhood_asset
    WHERE chain_id = ? ORDER BY asset_uid, contract_address LIMIT ?`)
    .all(row.chainId, officialAssetSourceDefinition.memberLimit + 1) as SqliteRow[];
  if (members.length > officialAssetSourceDefinition.memberLimit) {
    throw new Error("Stored official asset member count is invalid.");
  }
  return assertCommittedOfficialAssetSnapshot({
    sourceUri: row.sourceUri,
    sourceObservedAt: row.sourceObservedAt as never,
    rawResponseDigest: row.rawResponseDigest as never,
    memberSetDigest: row.memberSetDigest as never,
    candidateListDigest: row.candidateListDigest as never,
    chainId: row.chainId as never,
    members: members.map(decodeOfficialAssetMemberRow),
    revision: row["revision"] as never,
    updatedAt: row.updatedAt as never,
  });
}).deferred();

const validateDatabaseState = (database: Database.Database): void => {
  readProfileRaw(database);
  const owner = readOwnerRaw(database);
  if (owner !== undefined && database.prepare("SELECT 1 FROM presentation_card WHERE owner_generation = ? AND phase = 'invalid' LIMIT 1")
    .get(owner.ownerInstanceId) !== undefined) throw new Error("Current card state is invalid.");
  // Current authority and its exact recovery targets are startup inputs.
  // Retained history is admitted only by the exact/page reader that consumes it.
  readWalletRaw(database);
  for (const chainId of productChainIds) {
    readWalletPreferenceRaw(database, chainId);
    const chain = database.prepare(`SELECT ${chainIdField.projection()} FROM chain WHERE chain_id = ? LIMIT 1`).get(chainId) as SqliteRow | undefined;
    if (chain !== undefined && chainIdField.read(chain) !== chainId) throw new Error("Configured chain is inconsistent.");
  }
};

const bootstrapFreshDatabase = (database: Database.Database, now: UtcTimestamp): void => {
  exclusive(database, () => {
    if (database.prepare("SELECT 1 FROM sqlite_schema LIMIT 1").get() !== undefined) {
      throw new Error("Fresh SQLite state is not empty.");
    }
    database.exec(currentSqliteSchemaSql);
    database.pragma("user_version = 1");
    if (!hasExactCurrentSqliteStructure(database)) {
      throw new Error("Fresh SQLite structure is unavailable.");
    }
    database.prepare("INSERT INTO local_profile(singleton, profile_id, created_at) VALUES (1, ?, ?)")
      .run(createProfileId(), now);
    const initialWallet = encodeWalletConnectionStorage({ status: "unknown", reason: "reconciling" });
    const profile = readProfileRaw(database);
    database.prepare(`INSERT INTO current_wallet_connection(
      singleton, profile_id, revision, product_recovery_json, cleanup_recovery_json, status, reason, connection_id, expires_at, session_count, updated_at
    ) VALUES (1, ?, 0, NULL, NULL, ?, ?, ?, ?, ?, ?)`)
      .run(profile.profileId, initialWallet.status, initialWallet.reason, initialWallet.connectionId,
        initialWallet.expiresAt, initialWallet.sessionCount, now);
    validateDatabaseState(database);
  });
};

const removeIfPresent = async (path: string): Promise<boolean> => {
  try {
    await unlink(path);
    return true;
  }
  catch (error) {
    if (error instanceof Error && "code" in error && error.code === "ENOENT") return false;
    throw error;
  }
};

const sqliteArtifactSuffixes = Object.freeze(["", "-wal", "-shm"] as const);
const publicationStagingSuffixPattern = /^([1-9][0-9]*)-([A-Za-z0-9_-]{22})(?:-(wal|shm))?$/u;

const reconcilePublicationStaging = async (path: string): Promise<void> => {
  const directory = dirname(path);
  const prefix = `${basename(path)}.pending-`;
  let removed = false;
  for await (const entry of await opendir(directory)) {
    if (!entry.name.startsWith(prefix)) continue;
    const match = publicationStagingSuffixPattern.exec(entry.name.slice(prefix.length));
    if (match === null || !Number.isSafeInteger(Number(match[1]))) {
      throw new Error("SQLite publication staging name is invalid.");
    }
    try { decodeCanonicalBase64Url(match[2] as string, 16); }
    catch { throw new Error("SQLite publication staging name is invalid."); }
    const stagingPath = resolve(directory, entry.name);
    try {
      await attestOwnerOnlyStateFile(stagingPath);
    } catch (error) {
      if (error instanceof Error && "code" in error && error.code === "ENOENT") continue;
      throw error;
    }
    try { removed = await removeIfPresent(stagingPath) || removed; }
    catch (error) {
      if (process.platform === "win32" && error instanceof Error && "code" in error &&
        (error.code === "EPERM" || error.code === "EBUSY")) continue;
      throw error;
    }
  }
  if (removed) await syncDirectory(directory);
};

interface SqliteArtifactSet {
  readonly state: "fresh" | "existing";
}

interface ExistingSqliteArtifactSnapshot {
  readonly wal: OwnerOnlyStateFileObservation | undefined;
  readonly sharedMemory: OwnerOnlyStateFileObservation | undefined;
}

const artifactExists = async (path: string): Promise<boolean> => {
  try {
    await lstat(path);
    return true;
  } catch (error) {
    if (error instanceof Error && "code" in error && error.code === "ENOENT") return false;
    throw error;
  }
};

const captureOwnerOnlyArtifact = (
  path: string,
  size: Readonly<{ exact?: number }> = {},
): OwnerOnlyStateFileObservation => {
  const lease = acquireOwnerOnlyStateFileLease(path, size);
  try {
    lease.assertCurrent();
    return lease.observe();
  } finally {
    lease.close();
  }
};

const captureOptionalOwnerOnlyArtifact = (
  path: string,
): OwnerOnlyStateFileObservation | undefined => {
  try {
    return captureOwnerOnlyArtifact(path);
  } catch (error) {
    if (error instanceof Error && "code" in error && error.code === "ENOENT") return undefined;
    throw error;
  }
};

const captureExistingSqliteArtifacts = (
  path: string,
  mainLease: OwnerOnlyStateFileLease,
): ExistingSqliteArtifactSnapshot => {
  mainLease.assertCurrent();
  const wal = captureOptionalOwnerOnlyArtifact(`${path}-wal`);
  const sharedMemory = captureOptionalOwnerOnlyArtifact(`${path}-shm`);
  mainLease.assertCurrent();
  return Object.freeze({ wal, sharedMemory });
};

const assertReadOnlyArtifactTransition = (
  path: string,
  mainLease: OwnerOnlyStateFileLease,
  before: ExistingSqliteArtifactSnapshot,
): void => {
  mainLease.assertCurrent();
  const after = captureExistingSqliteArtifacts(path, mainLease);
  if (before.wal === undefined) {
    if (after.wal !== undefined && after.wal.size !== 0n) {
      throw new Error("SQLite read-only admission created a non-empty WAL.");
    }
  } else if (
    after.wal === undefined ||
    !sameOwnerOnlyStateFileIdentity(before.wal, after.wal)
  ) {
    throw new Error("SQLite read-only admission changed the existing WAL artifact.");
  }
  mainLease.assertCurrent();
};

const inspectSqliteArtifactSet = async (path: string): Promise<SqliteArtifactSet> => {
  const paths = sqliteArtifactSuffixes.map((suffix) => `${path}${suffix}`);
  const present = await Promise.all(paths.map(artifactExists));
  if (present.every((value) => !value)) {
    return Object.freeze({ state: "fresh" });
  }
  if (!present[0]) throw new Error("SQLite artifact set has no main database.");
  const existingPaths = paths.filter((_candidate, index) => present[index] === true);
  for (const artifact of existingPaths) await attestOwnerOnlyStateFile(artifact);
  return Object.freeze({ state: "existing" });
};

const settleSqliteArtifactSet = async (path: string): Promise<SqliteArtifactSet> => {
  let failure: unknown;
  for (let attempt = 0; attempt < sqliteOperationalLimits.artifactSetAttempts; attempt += 1) {
    try { return await inspectSqliteArtifactSet(path); }
    catch (error) {
      failure = error;
      await new Promise<void>((resolveTurn) => setImmediate(resolveTurn));
    }
  }
  throw failure;
};

interface OpenedDatabase {
  readonly database: Database.Database;
  readonly mainLease: OwnerOnlyStateFileLease;
}

type ReadOnlyStructureAdmission =
  | Readonly<{ current: true; mainLease: OwnerOnlyStateFileLease }>;

const admitExistingSqliteStructure = async (
  path: string,
): Promise<ReadOnlyStructureAdmission> => {
  const inspection = await settleSqliteArtifactSet(path);
  if (inspection.state !== "existing") throw new Error("Existing SQLite state is unavailable.");
  const mainLease = acquireOwnerOnlyStateFileLease(path);
  let database: Database.Database | undefined;
  let current: boolean | undefined;
  let failure: unknown;
  try {
    mainLease.assertCurrent();
    const before = captureExistingSqliteArtifacts(path, mainLease);
    try {
      database = new Database(path, { readonly: true, fileMustExist: true, timeout: sqliteOperationalLimits.busyTimeoutMilliseconds });
      mainLease.assertCurrent();
      current = hasExactCurrentSqliteStructure(database);
      mainLease.assertCurrent();
    } catch (error) {
      failure = error;
    } finally {
      if (database !== undefined) {
        try { database.close(); }
        catch (error) { failure ??= error; }
        database = undefined;
      }
    }
    try { assertReadOnlyArtifactTransition(path, mainLease, before); }
    catch (error) { failure ??= error; }
    if (failure !== undefined) throw failure;
    if (current === undefined) throw new Error("SQLite structure admission did not complete.");
    if (!current) {
      mainLease.close();
      throw createRuntimeStateResetRequiredError();
    }
    return Object.freeze({ current: true, mainLease });
  } catch (error) {
    try { database?.close(); } catch { /* Preserve the original failure. */ }
    try { mainLease.close(); } catch { /* Preserve the original failure. */ }
    throw error;
  }
};

const openCurrentDatabase = async (
  path: string,
): Promise<OpenedDatabase> => {
  const admission = await admitExistingSqliteStructure(path);
  const { mainLease } = admission;
  let database: Database.Database | undefined;
  try {
    mainLease.assertCurrent();
    database = new Database(path, { fileMustExist: true, timeout: sqliteOperationalLimits.busyTimeoutMilliseconds });
    configureExistingDatabase(database);
    mainLease.assertCurrent();
    if (!hasExactCurrentSqliteStructure(database)) {
      throw new Error("SQLite structure changed across the read-write transition.");
    }
    mainLease.assertCurrent();
    validateDatabaseState(database);
    mainLease.assertCurrent();
    await reconcilePublicationStaging(path);
    mainLease.assertCurrent();
    return Object.freeze({ database, mainLease });
  } catch (error) {
    try { database?.close(); } catch { /* Preserve the original failure. */ }
    try { mainLease.close(); } catch { /* Preserve the original failure. */ }
    throw error;
  }
};

const createAndPublishFreshDatabase = async (path: string, now: UtcTimestamp): Promise<void> => {
  const pending = `${path}.pending-${process.pid}-${randomBytes(16).toString("base64url")}`;
  let database: Database.Database | undefined;
  try {
    await createOwnerOnlyStateFile(pending);
    database = new Database(pending, { fileMustExist: true, timeout: sqliteOperationalLimits.busyTimeoutMilliseconds });
    configureFreshDatabase(database);
    await attestOwnerOnlyStateFile(pending);
    bootstrapFreshDatabase(database, now);
    database.pragma("wal_checkpoint(TRUNCATE)");
    database.close();
    database = undefined;
    const completedPending = await settleSqliteArtifactSet(pending);
    if (completedPending.state !== "existing") throw new Error("Fresh SQLite database is incomplete.");
    try {
      await link(pending, path);
      await syncDirectory(dirname(path));
    } catch (error) {
      if (!(error instanceof Error) || !("code" in error) ||
        (error.code !== "EEXIST" && error.code !== "ENOENT")) throw error;
    }
  } finally {
    try { database?.close(); } catch { /* Preserve the original failure. */ }
    const removed = [
      await removeIfPresent(pending),
      await removeIfPresent(`${pending}-wal`),
      await removeIfPresent(`${pending}-shm`),
    ].some(Boolean);
    if (removed) await syncDirectory(dirname(path));
  }
};

export interface RuntimeProfileReader {
  readProfile(): LocalProfile;
  readOwner(): RuntimeOwnerRecord | undefined;
  close(): void;
}

// Administrative observations admit existing state without publication, writable
// opening, or creation of credentials. The canonical SQL decoders remain here.
export const openRuntimeProfileReader = async (path: string): Promise<RuntimeProfileReader> => {
  let lease: OwnerOnlyStateFileLease | undefined;
  let database: Database.Database | undefined;
  let closing = false;
  const close = (): void => {
    closing = true;
    try {
      // Keep the lease until the dependent SQLite handle is proven closed.
      if (database !== undefined) { database.close(); database = undefined; }
      if (lease !== undefined) { lease.close(); lease = undefined; }
    } catch (error) { throw storageError(error); }
  };
  try {
    lease = (await admitExistingSqliteStructure(path)).mainLease;
    lease.assertCurrent();
    database = new Database(path, { readonly: true, fileMustExist: true, timeout: sqliteOperationalLimits.busyTimeoutMilliseconds });
    lease.assertCurrent();
    if (!hasExactCurrentSqliteStructure(database)) throw new Error("SQLite structure changed across the read-only transition.");
    const opened = database;
    const admittedLease = lease;
    const read = <T>(work: () => T): T => {
      try {
        if (closing) throw new RuntimeOperationError("runtime_state_unavailable");
        admittedLease.assertCurrent();
        const value = work();
        admittedLease.assertCurrent();
        return value;
      } catch (error) { throw storageError(error); }
    };
    read(() => readProfileRaw(opened));
    return Object.freeze({ readProfile: () => read(() => readProfileRaw(opened)),
      readOwner: () => read(() => readOwnerRaw(opened)),
      close });
  } catch (error) {
    const failure = storageError(error);
    try { close(); }
    catch (cleanup) {
      throw new RuntimeOperationError(failure instanceof RuntimeOperationError ? failure.failure.error.code : "runtime_state_unavailable", {
        cause: new AggregateError([failure, cleanup], "Runtime profile admission and cleanup failed."),
      });
    }
    throw failure;
  }
};

export class ProductDatabase {
  readonly #database: Database.Database;
  readonly #mainLease: OwnerOnlyStateFileLease;
  readonly #profileId: ProfileId;
  readonly #ownerStore: RuntimeOwnerStore;
  readonly #configuredChainStore: ConfiguredChainStore;
  readonly #walletStore: WalletProjectionStore;
  readonly #walletOperationStore: WalletOperationStore;
  readonly #walletReviewStore: WalletReviewStore;
  readonly #preparedWalletReviews = new WeakMap<WalletPreparedReview, readonly PresentationSnapshotRecord[]>();
  readonly #officialAssetSnapshotStore: OfficialAssetSnapshotStore;
  readonly #tokenCatalogReadStore: TokenCatalogQueryStore;
  readonly #accountTokenSelectionStore: AccountTokenSelectionStore;
  readonly #tokenCatalogStore: TokenCatalogStore;
  readonly #preparedTokenReviews = new WeakSet<PreparedTokenSelectionReview>();
  readonly #presentationSnapshotStore: PresentationSnapshotStore;
  readonly #presentationCardStore: PresentationCardStore;
  readonly #transactionLedgerStore: TransactionLedgerStore;
  readonly #configuredChains = new Set<EvmChainId>([productChainId]);
  #databaseClosed = false;
  #mainLeaseClosed = false;
  #writeTransaction: { readonly afterCommit: (() => void)[] } | undefined;

  private constructor(opened: OpenedDatabase) {
    this.#database = opened.database;
    this.#mainLease = opened.mainLease;
    this.#profileId = readProfileRaw(this.#database).profileId;
    this.#ownerStore = Object.freeze({
      readProfile: () => this.readProfile(),
      readOwner: () => this.readOwner(),
      publishOwner: (ownerInstanceId: string, configurationMac: string, acquiredAt: UtcTimestamp) =>
        this.publishOwner(ownerInstanceId, configurationMac, acquiredAt),
    });
    this.#configuredChainStore = Object.freeze({
      insertConfiguredChainIfAbsent: (chainId: EvmChainId) => this.insertConfiguredChainIfAbsent(chainId),
    });
    this.#walletStore = Object.freeze({
      read: () => this.readWalletConnection(),
      replace: (
        expectedRevision: string,
        connection: WalletConnectionData,
        productRecovery: WalletProductRecovery | null,
        cleanupRecovery: WalletCleanupRecovery | null,
        updatedAt: UtcTimestamp,
        revalidationSourceIds: readonly string[],
        observedSourceIds: readonly string[] | null,
        recoveryTransition?: WalletOperationTransitionCommand,
      ) => this.replaceWalletConnection(
        expectedRevision,
        connection,
        productRecovery,
        cleanupRecovery,
        updatedAt,
        revalidationSourceIds,
        observedSourceIds,
        recoveryTransition,
      ),
      readPreference: (chainId: EvmChainId) => this.readWalletPreference(chainId),
      selectAccount: (input: WalletSelectAccountInput, cardAdmission?: CardDecisionAdmission) => this.selectWalletAccount(input, cardAdmission),
    });
    this.#walletReviewStore = Object.freeze({
      prepare: (input, review) => this.prepareWalletReview(input, review),
      commit: (prepared) => this.commitWalletReview(prepared),
      discard: (prepared) => { this.#preparedWalletReviews.delete(prepared); },
      read: (review) => this.readWalletReview(review),
      get: (operationId) => this.getWalletReviewSource(operationId),
      readTargets: (review) => this.readWalletReviewTargets(review),
    } satisfies WalletReviewStore);
    this.#walletOperationStore = Object.freeze({
      read: (operationId) => this.readWalletOperation(operationId),
      readActive: () => this.readActiveWalletOperation(),
      create: (operation, cardAdmission) => this.createWalletOperation(operation, cardAdmission),
      transition: (command) => this.transitionWalletOperation(command),
    } satisfies WalletOperationStore);
    this.#officialAssetSnapshotStore = Object.freeze({
      readSnapshot: (requireCurrent = false) => this.readOfficialAssetSnapshot(requireCurrent),
      markRefreshFailed: (revision) => {
        this.#writeWithIdentity(() => {
          if (this.#database.prepare("UPDATE robinhood_asset_snapshot SET refresh_failed = 1 WHERE revision = ?")
            .run(revision).changes !== 1) throw new RuntimeOperationError("state_conflict");
        });
      },
      replaceSnapshot: (snapshot, expectedRevision) =>
        this.replaceOfficialAssetSnapshot(snapshot, expectedRevision),
    } satisfies OfficialAssetSnapshotStore);
    this.#tokenCatalogReadStore = Object.freeze({
      getSelection: (account, asset) => this.getTokenSelection(account, asset),
      getSelectionState: (account) => this.getTokenSelectionState(account),
      listSelections: (input) => this.listTokenSelections(input),
    } satisfies TokenCatalogQueryStore);
    this.#accountTokenSelectionStore = Object.freeze({
      isAccountRetained: (account) => this.isAccountRetained(account),
      getState: (account) => this.getTokenSelectionState(account),
      getForAccount: ({ account, asset }) => this.getTokenSelection(account, asset),
      listIncludedForAccount: (input) => this.listIncludedTokenSelections(input),
      initializeDefaults: (input) => this.initializeDefaultTokenSelections(input),
    } satisfies AccountTokenSelectionStore);
    this.#tokenCatalogStore = Object.freeze({
      prepareReviewSource: (input, result) => this.prepareTokenReviewSource(input, result),
      commitReviewSource: (prepared) => this.commitTokenReviewSource(prepared),
      discardReviewSource: (prepared) => { this.#preparedTokenReviews.delete(prepared); },
      readReviewSource: (operationId) => this.readTokenReviewSource(operationId),
      getSelection: (account, asset) => this.getTokenSelection(account, asset),
      getSelectionState: (account) => this.getTokenSelectionState(account),
      listSelections: (input) => this.listTokenSelections(input),
      readOperation: (operationId) => this.readTokenSelectionOperation(operationId),
      applySelectionChange: (input) => this.applyTokenSelectionChange(input),
    } satisfies TokenCatalogStore);
    this.#presentationSnapshotStore = Object.freeze({
      prepare: (input) => createPresentationSnapshot(input),
      commit: (input) => this.commitPresentationSnapshot(input),
      read: (snapshotId) => this.readPresentationSnapshot(snapshotId),
      readMetadata: (snapshotId) => this.readPresentationSnapshotMetadata(snapshotId),
      readResultChunk: (input) => this.readPresentationSnapshotResultChunk(input),
    } satisfies PresentationSnapshotStore);
    this.#presentationCardStore = createPresentationCardStore(this.#database, {
      afterCommit: (cleanup) => this.#afterWriteCommit(cleanup),
      read: (operation) => {
        try { return this.#readWithIdentity(operation); }
        catch (error) { throw error instanceof CardError ? error : storageError(error); }
      },
      write: (operation) => {
        try { return this.#writeWithIdentity(operation); }
        catch (error) { throw error instanceof CardError ? error : storageError(error); }
      },
    }, {
      insert: (record) => this.insertPresentationSnapshot(record),
      currentOwner: () => {
        const profile = readProfileRaw(this.#database);
        const owner = readOwnerRaw(this.#database);
        if (owner === undefined) throw new RuntimeOperationError("runtime_state_unavailable");
        return {profileId: profile.profileId, ownerGeneration: owner.ownerInstanceId};
      },
      commitWalletReview: (prepared) => this.commitWalletReview(prepared),
      commitTokenReview: (prepared) => this.commitTokenReviewSource(prepared),
    });
    this.#transactionLedgerStore = Object.freeze({
      read: (account, hash) => this.readLedgerRecord(account, hash),
      list: (account, cursor, limit) => this.listLedgerRecords(account, cursor, limit),
      revision: (account) => this.readLedgerRevision(account),
      listReconciliation: (account, cursor, limit) => this.listLedgerRecords(account, cursor, limit, true),
      readSendHold: (account) => this.readSendHold(account),
      acquireSendHold: (account, revision) => this.acquireSendHold(account, revision),
      releaseSendHold: (account, generation) => this.releaseSendHold(account, generation),
      commitInspection: (input, clock) => this.commitLedgerInspection(input, clock),
      write: (value, revision, releaseGeneration) => this.writeLedgerRecord(value, revision, releaseGeneration),
    } satisfies TransactionLedgerStore);
  }

  static async open(
    path: string,
    nowInput: UtcTimestamp,
  ): Promise<ProductDatabase> {
    try {
      const now = parseUtcTimestamp(nowInput);
      const initial = await settleSqliteArtifactSet(path);
      let publicationFailure: unknown;
      if (initial.state === "fresh") {
        try { await createAndPublishFreshDatabase(path, now); }
        catch (error) { publicationFailure = error; }
      }
      if (publicationFailure !== undefined) {
        try { return new ProductDatabase(await openCurrentDatabase(path)); }
        catch (error) {
          if (getRuntimeStateResetRequiredError(error) !== undefined) throw error;
          throw publicationFailure;
        }
      }
      return new ProductDatabase(await openCurrentDatabase(path));
    } catch (error) { throw storageError(error); }
  }

  ownerStore(): RuntimeOwnerStore { return this.#ownerStore; }
  configuredChainStore(): ConfiguredChainStore { return this.#configuredChainStore; }
  walletStore(): WalletProjectionStore { return this.#walletStore; }
  walletOperationStore(): WalletOperationStore { return this.#walletOperationStore; }
  walletReviewStore(): WalletReviewStore { return this.#walletReviewStore; }
  officialAssetSnapshotStore(): OfficialAssetSnapshotStore { return this.#officialAssetSnapshotStore; }
  tokenCatalogReadStore(): TokenCatalogQueryStore { return this.#tokenCatalogReadStore; }
  accountTokenSelectionStore(): AccountTokenSelectionStore {
    return this.#accountTokenSelectionStore;
  }
  tokenCatalogStore(): TokenCatalogStore { return this.#tokenCatalogStore; }
  presentationCardStore(): PresentationCardStore { return this.#presentationCardStore; }
  presentationSnapshotStore(): PresentationSnapshotStore { return this.#presentationSnapshotStore; }
  transactionLedgerStore(): TransactionLedgerStore { return this.#transactionLedgerStore; }

  private findLedgerRecord(chainId: EvmChainId, hash: TransactionLedgerRecord["transactionHash"],
    visibleTo?: EvmAccountIdentity["address"]): TransactionLedgerRecord | null {
    const rows = visibleTo === undefined
      ? this.#database.prepare(`${ledgerSelect} WHERE chain_id = ? AND transaction_hash = ? LIMIT 2`).all(chainId, hash)
      : this.#database.prepare(`${ledgerSelect} WHERE chain_id = ? AND transaction_hash = ? AND account_address = ? LIMIT 2`)
          .all(chainId, hash, visibleTo);
    if (rows.length > 1) throw new Error("Transaction ledger key is duplicated.");
    return rows.length ? decodeLedgerRow(rows[0] as SqliteRow) : null;
  }

  private readLedgerRecord(accountInput: EvmAccountIdentity, hashInput: TransactionLedgerRecord["transactionHash"]): TransactionLedgerRecord | null {
    try {
      const account = parseEvmAccountIdentity(accountInput);
      const hash = parseHash32(hashInput);
      return this.#readWithIdentity(() => {
        this.readLedgerRevision(account);
        return this.findLedgerRecord(account.chainId, hash, account.address);
      });
    } catch (error) { throw storageError(error); }
  }

  private listLedgerRecords(accountInput: EvmAccountIdentity, cursorInput: Parameters<TransactionLedgerStore["list"]>[1], limit: number, reconciliation = false): readonly TransactionLedgerRecord[] {
    try {
      const account = parseEvmAccountIdentity(accountInput);
      const cursor = cursorInput === null ? null : parseHash32(cursorInput);
      if (!Number.isSafeInteger(limit) || limit < 1 || limit > receiptActivityLimits.pageSize + 1) throw new TypeError("Invalid ledger page limit.");
      return this.#readWithIdentity(() => {
        this.readLedgerRevision(account);
        const rows = this.#database.prepare(`${ledgerSelect} WHERE chain_id = ? AND account_address = ?
          ${reconciliation ? "AND reconciliation_candidate = 1" : ""}
          ${cursor === null ? "" : "AND transaction_hash > ?"} ORDER BY transaction_hash LIMIT ?`)
          .all(account.chainId, account.address, ...(cursor === null ? [] : [cursor]), limit) as SqliteRow[];
        return Object.freeze(rows.map(decodeLedgerRow));
      });
    } catch (error) { throw storageError(error); }
  }

  private readLedgerRevision(accountInput: EvmAccountIdentity): string {
    try {
      const account = parseEvmAccountIdentity(accountInput);
      return this.#readWithIdentity(() => {
        const row = this.#database.prepare(`SELECT typeof(revision) AS storageClass,
          CASE WHEN typeof(revision) = 'integer' THEN revision END AS revision
          FROM transaction_ledger_revision WHERE chain_id = ? AND account_address = ?`)
          .safeIntegers(true).get(account.chainId, account.address) as {storageClass: unknown; revision: unknown} | undefined;
        if (row === undefined) {
          if (this.#database.prepare("SELECT 1 FROM transaction_ledger WHERE chain_id = ? AND account_address = ? LIMIT 1")
            .get(account.chainId, account.address) !== undefined) throw new Error("Ledger revision is unavailable.");
          return "0";
        }
        if (row.storageClass !== "integer" || typeof row.revision !== "bigint") throw new Error("Ledger revision is invalid.");
        const chain = this.#database.prepare(`SELECT ${chainIdField.projection()} FROM chain WHERE chain_id = ?`).get(account.chainId) as SqliteRow | undefined;
        if (chain === undefined || chainIdField.read(chain) !== account.chainId) throw new Error("Ledger chain is unavailable.");
        return ledgerRevisionSchema.parse(row.revision.toString());
      });
    } catch (error) { throw storageError(error); }
  }

  private readSendHold(input: EvmAccountIdentity): string | null {
    try {
      const account = evmAccountIdentitySchema.parse(input);
      return this.#readWithIdentity(() => {
        const row = this.#database.prepare(`SELECT ${holdGenerationField.projection()} FROM account_send_hold
          WHERE chain_id = ? AND account_address = ?`).get(account.chainId, account.address) as SqliteRow | undefined;
        return row === undefined ? null : operationIdSchema.parse(holdGenerationField.read(row));
      });
    } catch (error) { throw storageError(error); }
  }

  private acquireSendHold(input: EvmAccountIdentity, expectedRevision: string): string {
    try {
      const account = evmAccountIdentitySchema.parse(input);
      const expected = ledgerRevisionSchema.parse(expectedRevision);
      return this.#writeWithIdentity(() => {
        if (this.readLedgerRevision(account) !== expected || this.readSendHold(account) !== null) {
          throw new RuntimeOperationError("state_conflict");
        }
        const generation = createOperationId();
        this.#database.prepare("INSERT INTO account_send_hold(chain_id, account_address, generation) VALUES (?, ?, ?)")
          .run(account.chainId, account.address, generation);
        return generation;
      });
    } catch (error) { throw storageError(error); }
  }

  private releaseSendHold(input: EvmAccountIdentity, generation: string): void {
    try {
      const account = evmAccountIdentitySchema.parse(input);
      const owner = operationIdSchema.parse(generation);
      this.#writeWithIdentity(() => {
        const removed = this.#database.prepare("DELETE FROM account_send_hold WHERE chain_id = ? AND account_address = ? AND generation = ?")
          .run(account.chainId, account.address, owner);
        if (removed.changes !== 1) throw new RuntimeOperationError("state_conflict");
      });
    } catch (error) { throw storageError(error); }
  }

  private commitLedgerInspection(input: LedgerInspectionInput, clock: {now(): UtcTimestamp}): LedgerInspectionCommit {
    try {
      return this.#writeWithIdentity(() => {
        const stored = this.findLedgerRecord(input.account.chainId, input.transactionHash);
        const revision = this.readLedgerRevision(input.account);
        if (stored && !sameEvmAccountIdentity(stored.account, input.account)) {
          this.readLedgerRevision(stored.account);
        }
        const scanChanged = input.scanRevision !== undefined && input.scanRevision !== revision;
        const status = input.inspection.data.status;
        const correlated = input.recovery && this.readSendHold(input.account) === input.recovery.generation ? input.recovery : null;
        const matchedHold = status === "pending" || status === "included" ? correlated : null;

        const {record, foreignSender} = recordReceiptInspection(stored, input, matchedHold, clock, correlated?.reorg ?? null);
        const nextRevision = record && !foreignSender ? this.persistLedgerChange(stored, record, revision) : revision;
        if (matchedHold) this.releaseSendHold(input.account, matchedHold.generation);
        return {record, revision:nextRevision, scanChanged, hold:matchedHold ? "released" : correlated ? "retained" : null, foreignSender};
      });
    } catch (error) {
      if (error instanceof ReceiptActivityError) throw error;
      if (getChainOperationFailure(error)?.error.code === "source_inconsistent") throw new ReceiptActivityError("source_inconsistent");
      throw storageError(error);
    }
  }

  private writeLedgerRecord(input: TransactionLedgerRecord, expectedRevision?: string, releaseGeneration?: string): string {
    try {
      const captured = transactionLedgerRecordSchema.parse(captureCanonicalJson(input));
      const expected = expectedRevision === undefined ? undefined : ledgerRevisionSchema.parse(expectedRevision);
      return this.#writeWithIdentity(() => {
        const revision = this.readLedgerRevision(captured.account);
        if (expected !== undefined && expected !== revision) throw new RuntimeOperationError("state_conflict");
        const old = this.findLedgerRecord(captured.account.chainId, captured.transactionHash);
        if (old && !sameEvmAccountIdentity(old.account, captured.account)) throw new RuntimeOperationError("state_conflict");
        const nextRevision = this.persistLedgerChange(old, captured, revision);
        if (releaseGeneration !== undefined) this.releaseSendHold(captured.account, releaseGeneration);
        return nextRevision;
      });
    } catch (error) { throw storageError(error); }
  }

  // Both writers call this inside the transaction that admitted the key and its owner.
  private persistLedgerChange(previous: TransactionLedgerRecord | null, next: TransactionLedgerRecord, revision: string): string {
    assertLedgerTransition(previous, next);
    const text = canonicalJsonStringify(captureCanonicalJson(next));
    if (previous && canonicalJsonStringify(captureCanonicalJson(previous)) === text) return revision;
    const current = BigInt(revision);
    if (current >= ledgerRevisionMaximum) throw new RuntimeOperationError("runtime_state_unavailable");
    const nextRevision = current + 1n;
    this.#database.prepare(`INSERT INTO transaction_ledger_revision(chain_id, account_address, revision)
      VALUES (?, ?, ?) ON CONFLICT(chain_id, account_address) DO UPDATE SET revision = excluded.revision`)
      .run(next.account.chainId, next.account.address, nextRevision);
    this.#database.prepare(`INSERT INTO transaction_ledger (chain_id, transaction_hash, account_address, record_json)
      VALUES (?, ?, ?, ?) ON CONFLICT (chain_id, transaction_hash) DO UPDATE SET record_json = excluded.record_json`)
      .run(next.account.chainId, next.transactionHash, next.account.address, text);
    return nextRevision.toString();
  }

  close(): void {
    let failure: unknown;
    if (!this.#databaseClosed) {
      try {
        this.#database.close();
        this.#databaseClosed = true;
      } catch (error) { failure = error; }
    }
    if (this.#databaseClosed && !this.#mainLeaseClosed) {
      try {
        this.#mainLease.close();
        this.#mainLeaseClosed = true;
      } catch (error) { failure ??= error; }
    }
    if (failure !== undefined) throw storageError(failure);
  }

  #readWithIdentity<Result>(operation: () => Result): Result {
    this.#mainLease.assertCurrent();
    // Exact values and their parents are admitted on one SQLite snapshot.
    // Nested reads reuse this owner's existing write/read transaction.
    const result = this.#database.inTransaction ? operation() : this.#database.transaction(operation).deferred();
    this.#mainLease.assertCurrent();
    return result;
  }

  #writeWithIdentity<Result>(operation: () => Result): Result {
    this.#mainLease.assertCurrent();
    if (this.#writeTransaction !== undefined) {
      if (!this.#database.inTransaction) throw new RuntimeOperationError("runtime_state_unavailable");
      const value = operation();
      this.#mainLease.assertCurrent();
      return value;
    }
    // Only this ProductDatabase owner's transaction may contain a nested write.
    if (this.#database.inTransaction) throw new RuntimeOperationError("runtime_state_unavailable");
    const transaction = {afterCommit: [] as (() => void)[]};
    try {
      const result = exclusive(this.#database, () => {
        this.#writeTransaction = transaction;
        this.#mainLease.assertCurrent();
        const value = operation();
        this.#mainLease.assertCurrent();
        return value;
      });
      for (const cleanup of transaction.afterCommit) cleanup();
      return result;
    } finally {
      this.#writeTransaction = undefined;
    }
  }

  #afterWriteCommit(cleanup: () => void): void {
    const transaction = this.#writeTransaction;
    if (transaction === undefined || !this.#database.inTransaction) {
      throw new RuntimeOperationError("runtime_state_unavailable");
    }
    transaction.afterCommit.push(cleanup);
  }

  private readProfile(): LocalProfile {
    try { return this.#readWithIdentity(() => readProfileRaw(this.#database)); }
    catch (error) { throw storageError(error); }
  }

  private commitPresentationSnapshot(
    input: Parameters<PresentationSnapshotStore["commit"]>[0],
  ): PresentationSnapshotResult<PresentationSnapshotRecord> {
    const candidate = createPresentationSnapshot(input);
    if (candidate.status === "unavailable") return candidate;
    try { return this.#writeWithIdentity(() => this.insertPresentationSnapshot(candidate.value)); }
    catch { return presentationUnavailable("runtime_unavailable"); }
  }

  private insertPresentationSnapshot(record: PresentationSnapshotRecord): PresentationSnapshotResult<PresentationSnapshotRecord> {
    if (!this.#database.inTransaction) throw new TypeError("Snapshot insertion requires the existing database transaction.");
    const existingRows = this.#database.prepare(`${snapshotSelect} WHERE snapshot_id = ?`)
      .all(record.snapshotId) as SqliteRow[];
    if (existingRows.length > 1) return presentationUnavailable("snapshot_inconsistent");
    const existing = existingRows[0];
    if (existing !== undefined) {
      try {
        const admitted = decodePresentationSnapshotRow(existing);
        return samePresentationSnapshot(admitted, record)
          ? presentationAvailable(admitted)
          : presentationUnavailable("snapshot_inconsistent");
      } catch { return presentationUnavailable("snapshot_inconsistent"); }
    }
    const inserted = this.#database.prepare(`INSERT INTO presentation_snapshot(
      snapshot_id, contract_id, contract_version, input_bytes, input_digest,
      result_bytes, result_digest, result_chunk_digests_json
    ) VALUES (?, ?, ?, ?, ?, ?, ?, ?)`).run(
      record.snapshotId,
      record.contractId,
      record.contractVersion,
      Buffer.from(record.inputBytes),
      record.inputDigest,
      Buffer.from(record.resultBytes),
      record.resultDigest,
      encodePresentationResultChunkDigests(record.resultBytes),
    );
    if (inserted.changes !== 1) throw new TypeError("Presentation snapshot was not inserted.");
    return presentationAvailable(record);
  }

  private readPresentationSnapshot(
    snapshotId: string,
  ): PresentationSnapshotResult<PresentationSnapshotRecord> {
    if (!presentationSnapshotIdPattern.test(snapshotId)) return presentationUnavailable("snapshot_inconsistent");
    try {
      return this.#readWithIdentity(() => {
        const rows = this.#database.prepare(`${snapshotSelect} WHERE snapshot_id = ?`)
          .all(snapshotId) as SqliteRow[];
        if (rows.length === 0) return presentationUnavailable("snapshot_missing");
        if (rows.length !== 1 || rows[0] === undefined) {
          return presentationUnavailable("snapshot_inconsistent");
        }
        try { return presentationAvailable(decodePresentationSnapshotRow(rows[0])); }
        catch { return presentationUnavailable("snapshot_inconsistent"); }
      });
    } catch { return presentationUnavailable("runtime_unavailable"); }
  }

  private readPresentationSnapshotMetadata(snapshotId: string): PresentationSnapshotResult<PresentationSnapshotMetadata> {
    if (!presentationSnapshotIdPattern.test(snapshotId)) return presentationUnavailable("snapshot_inconsistent");
    try {
      return this.#readWithIdentity(() => {
        const raw = this.#database.prepare(`SELECT ${snapshotIdField.projection()},
          ${contractIdField.projection()}, ${contractVersionField.projection()}, ${snapshotInputField.projection()},
          ${inputDigestField.projection()}, ${resultDigestField.projection()}, ${resultChunkDigestsField.projection()},
          CASE WHEN typeof(result_bytes) = 'blob' AND octet_length(result_bytes) BETWEEN 1 AND ${presentationSnapshotLimits.resultBytes}
            THEN octet_length(result_bytes) END AS resultUtf8Bytes
          FROM presentation_snapshot WHERE snapshot_id = ?`).get(snapshotId) as SqliteRow | undefined;
        if (raw === undefined) return presentationUnavailable("snapshot_missing");
        try {
          const contract = parsePresentationContractIdentity(contractIdField.read(raw), contractVersionField.read(raw));
          const inputBytes = snapshotInputField.read(raw);
          const inputDigest = inputDigestField.read(raw);
          const resultDigest = resultDigestField.read(raw);
          const resultUtf8Bytes = raw["resultUtf8Bytes"];
          if (!Buffer.isBuffer(inputBytes) || !Number.isSafeInteger(resultUtf8Bytes) ||
            (resultUtf8Bytes as number) < 1 || (resultUtf8Bytes as number) > presentationSnapshotLimits.resultBytes ||
            sha256Bytes(inputBytes) !== inputDigest) throw new Error("Snapshot metadata is invalid.");
          admitCanonicalBytes(inputBytes);
          decodePresentationResultChunkDigests(resultChunkDigestsField.read(raw),
            Math.ceil((resultUtf8Bytes as number) / presentationSnapshotLimits.resultChunkBytes));
          if (snapshotIdField.read(raw) !== snapshotId || presentationSnapshotIdentity({...contract,
            inputBytes: inputBytes.length, inputDigest, resultBytes: resultUtf8Bytes as number, resultDigest}) !== snapshotId) {
            throw new Error("Snapshot metadata identity changed.");
          }
          return presentationAvailable(Object.freeze({snapshotId, ...contract, inputBytes: Uint8Array.from(inputBytes),
            inputDigest, resultDigest, resultUtf8Bytes: resultUtf8Bytes as number}));
        } catch {return presentationUnavailable("snapshot_inconsistent");}
      });
    } catch {return presentationUnavailable("runtime_unavailable");}
  }

  private readPresentationSnapshotResultChunk(
    input: Parameters<PresentationSnapshotStore["readResultChunk"]>[0],
  ): ReturnType<PresentationSnapshotStore["readResultChunk"]> {
    if (
      !presentationSnapshotIdPattern.test(input.snapshotId) ||
      !Number.isSafeInteger(input.index) || input.index < 0
    ) return presentationUnavailable("snapshot_inconsistent");
    try {
      return this.#readWithIdentity(() => {
        const offset = input.index * presentationSnapshotLimits.resultChunkBytes;
        if (!Number.isSafeInteger(offset)) return presentationUnavailable("snapshot_inconsistent");
        const rows = this.#database.prepare(`SELECT ${snapshotIdField.projection()},
          ${contractIdField.projection()}, ${contractVersionField.projection()},
          typeof(input_bytes) AS inputStorageClass, octet_length(input_bytes) AS inputBytes,
          ${inputDigestField.projection()},
          typeof(result_bytes) AS resultStorageClass, octet_length(result_bytes) AS resultBytes,
          ${resultDigestField.projection()}, ${resultChunkDigestsField.projection()},
          CASE WHEN typeof(result_bytes) = 'blob' AND
            octet_length(result_bytes) BETWEEN 1 AND ${presentationSnapshotLimits.resultBytes}
            THEN substr(result_bytes, ?, ?) END AS chunkBytes
          FROM presentation_snapshot WHERE snapshot_id = ?`).all(
            offset + 1,
            presentationSnapshotLimits.resultChunkBytes,
            input.snapshotId,
          ) as SqliteRow[];
        if (rows.length === 0) return presentationUnavailable("snapshot_missing");
        const raw = rows[0];
        if (rows.length !== 1 || raw === undefined || !Buffer.isBuffer(raw["chunkBytes"]) ||
          raw["inputStorageClass"] !== "blob" || raw["resultStorageClass"] !== "blob" ||
          !Number.isSafeInteger(raw["inputBytes"]) || (raw["inputBytes"] as number) < 1 ||
          (raw["inputBytes"] as number) > presentationSnapshotLimits.inputBytes ||
          !Number.isSafeInteger(raw["resultBytes"]) || (raw["resultBytes"] as number) < 1 ||
          (raw["resultBytes"] as number) > presentationSnapshotLimits.resultBytes) {
          return presentationUnavailable("snapshot_inconsistent");
        }
        let row: PresentationSnapshotMetadataRow;
        try {
          row = {
            snapshotId: snapshotIdField.read(raw),
            contractId: contractIdField.read(raw),
            contractVersion: contractVersionField.read(raw),
            inputBytes: raw["inputBytes"] as number,
            inputDigest: inputDigestField.read(raw),
            resultBytes: raw["resultBytes"] as number,
            resultDigest: resultDigestField.read(raw),
            resultChunkDigestsJson: resultChunkDigestsField.read(raw),
            chunkBytes: raw["chunkBytes"],
          };
        } catch { return presentationUnavailable("snapshot_inconsistent"); }
        let expectedId: string;
        try {
          expectedId = presentationSnapshotIdentity({
            contractId: row.contractId,
            contractVersion: row.contractVersion,
            inputBytes: row.inputBytes,
            inputDigest: row.inputDigest,
            resultBytes: row.resultBytes,
            resultDigest: row.resultDigest,
          });
        } catch { return presentationUnavailable("snapshot_inconsistent"); }
        const chunkCount = Math.ceil(row.resultBytes / presentationSnapshotLimits.resultChunkBytes);
        let chunkDigests: readonly string[];
        try {
          chunkDigests = decodePresentationResultChunkDigests(
            row.resultChunkDigestsJson,
            chunkCount,
          );
        } catch { return presentationUnavailable("snapshot_inconsistent"); }
        const expectedBytes = input.index === chunkCount - 1
          ? row.resultBytes - offset
          : presentationSnapshotLimits.resultChunkBytes;
        if (
          expectedId !== input.snapshotId || input.index >= chunkCount ||
          expectedBytes < 1 || row.chunkBytes.length !== expectedBytes ||
          chunkDigests[input.index] !== sha256Bytes(row.chunkBytes)
        ) return presentationUnavailable("snapshot_inconsistent");
        return presentationAvailable(Object.freeze({
          snapshotId: input.snapshotId,
          index: input.index,
          bytes: Uint8Array.from(row.chunkBytes),
        }));
      });
    } catch { return presentationUnavailable("runtime_unavailable"); }
  }

  private readOwner(): RuntimeOwnerRecord | undefined {
    try { return this.#readWithIdentity(() => readOwnerRaw(this.#database)); }
    catch (error) { throw storageError(error); }
  }

  private publishOwner(
    ownerInstanceId: string,
    configurationMacInput: string,
    acquiredAtInput: UtcTimestamp,
  ): RuntimeOwnerRecord {
    try {
      const parsedInstanceId = parseOwnerInstanceId(ownerInstanceId);
      const configurationMac = parseRuntimeConfigurationMac(configurationMacInput);
      const acquiredAt = parseUtcTimestamp(acquiredAtInput);
      return this.#writeWithIdentity(() => {
        const profile = readProfileRaw(this.#database);
        const current = readOwnerRaw(this.#database);
        const revision = (BigInt(current?.ownerRevision ?? "0") + 1n).toString(10);
        if (Buffer.byteLength(revision, "utf8") > runtimeOwnerRevisionBytes) {
          throw new RuntimeOperationError("runtime_state_unavailable");
        }
        this.#database.prepare(`INSERT INTO runtime_owner(
          singleton, profile_id, owner_instance_id, configuration_mac, process_id,
          owner_revision, acquired_at
        ) VALUES (1, ?, ?, ?, ?, ?, ?)
        ON CONFLICT(singleton) DO UPDATE SET
          profile_id = excluded.profile_id,
          owner_instance_id = excluded.owner_instance_id,
          configuration_mac = excluded.configuration_mac,
          process_id = excluded.process_id,
          owner_revision = excluded.owner_revision,
          acquired_at = excluded.acquired_at`)
          .run(
            profile.profileId,
            parsedInstanceId,
            configurationMac,
            process.pid,
            revision,
            acquiredAt,
          );
        return readOwnerRaw(this.#database) as RuntimeOwnerRecord;
      });
    } catch (error) { throw storageError(error); }
  }

  private retainWalletAccount(profileId: string, account: EvmAccountIdentity): void {
    this.#database.prepare(`INSERT INTO account(profile_id, chain_id, account_address)
    VALUES (?, ?, ?) ON CONFLICT(profile_id, chain_id, account_address) DO NOTHING`)
    .run(profileId, account.chainId, account.address);
    const rows = this.#database.prepare(`${accountSelect}
    WHERE profile_id = ? AND chain_id = ? AND account_address = ?`)
    .all(profileId, account.chainId, account.address) as SqliteRow[];
    if (rows.length !== 1 || rows[0] === undefined) throw new Error("Account persistence failed.");
    decodeStoredAccountRecordKey(rows[0]);
  }

  private insertConfiguredChainIfAbsent(chainIdInput: EvmChainId): void {
    try {
      const chainId = parseEvmChainId(chainIdInput);
      this.#writeWithIdentity(() => {
        this.#database.prepare("INSERT INTO chain(chain_id) VALUES (?) ON CONFLICT(chain_id) DO NOTHING")
          .run(chainId);
        const rows = this.#database.prepare(`SELECT ${chainIdField.projection()} FROM chain WHERE chain_id = ?`)
          .all(chainId) as SqliteRow[];
        if (rows.length !== 1 || rows[0] === undefined || parseEvmChainId(chainIdField.read(rows[0])) !== chainId) {
          throw new Error("Configured chain identity is unavailable.");
        }
      });
      if (productChainIds.includes(chainId)) this.#configuredChains.add(chainId);
    } catch (error) { throw storageError(error); }
  }

  private readWalletConnection(): WalletConnectionRecord {
    try { return this.#readWithIdentity(() => readWalletRaw(this.#database)); }
    catch (error) { throw storageError(error); }
  }

  private replaceWalletConnection(
    expectedRevisionInput: string,
    connectionInput: WalletConnectionData,
    productRecoveryInput: WalletProductRecovery | null,
    cleanupRecoveryInput: WalletCleanupRecovery | null,
    updatedAtInput: UtcTimestamp,
    revalidationSourceIdsInput: readonly string[],
    observedSourceIdsInput: readonly string[] | null,
    recoveryTransition?: WalletOperationTransitionCommand,
  ): WalletConnectionRecord {
    try {
      const expectedRevision = parseWalletLocalRevision(expectedRevisionInput);
      const updatedAt = parseUtcTimestamp(updatedAtInput);
      const productRecovery = productRecoveryInput === null ? null : walletProductRecoverySchema.parse(captureCanonicalJson(productRecoveryInput));
      const cleanupRecovery = cleanupRecoveryInput === null ? null : walletCleanupRecoverySchema.parse(captureCanonicalJson(cleanupRecoveryInput));
      const productBytes = productRecovery === null ? null : canonicalBytes(captureCanonicalJson(productRecovery));
      const cleanupBytes = cleanupRecovery === null ? null : canonicalBytes(captureCanonicalJson(cleanupRecovery));
      if ((productBytes !== null && productBytes.length > walletConnectionStorageLimits.productRecoveryJson) ||
          (cleanupBytes !== null && cleanupBytes.length > walletConnectionStorageLimits.cleanupRecoveryJson)) {
        throw new TypeError("Wallet recovery value exceeds its owning contract.");
      }
      if (!Array.isArray(revalidationSourceIdsInput) || revalidationSourceIdsInput.length > walletSdkCollectionLimit) {
        throw new TypeError("Wallet revalidation source set is invalid.");
      }
      const revalidationSourceIds = revalidationSourceIdsInput.map((source) => walletConnectionIdSchema.parse(source));
      if (!isStrictlyOrderedUnique(revalidationSourceIds)) {
        throw new TypeError("Wallet revalidation source set is invalid.");
      }
      if (observedSourceIdsInput !== null && (!Array.isArray(observedSourceIdsInput) || observedSourceIdsInput.length > walletSdkCollectionLimit)) {
        throw new TypeError("Wallet observed source set is invalid.");
      }
      const observedSourceIds = observedSourceIdsInput === null ? null : observedSourceIdsInput.map((source) => walletConnectionIdSchema.parse(source));
      if (observedSourceIds !== null && !isStrictlyOrderedUnique(observedSourceIds)) {
        throw new TypeError("Wallet observed source set is invalid.");
      }
      const connection = parseCapabilityDataAt(walletConnectionCapability, connectionInput, updatedAt);
      if (connection.status === "connected" && (productRecovery !== null || cleanupRecovery !== null || revalidationSourceIds.includes(connection.connectionId))) {
        throw new TypeError("A connected Wallet cannot require revalidation.");
      }
      if (connection.status === "connected" && observedSourceIds !== null && !observedSourceIds.includes(connection.connectionId)) {
        throw new TypeError("Connected Wallet source is absent from its complete observation.");
      }
      return this.#writeWithIdentity(() => {
        const profile = readProfileRaw(this.#database);
        if (profile.profileId !== this.#profileId) throw new Error("Wallet profile changed across storage admission.");
        const current = readWalletRaw(this.#database);
        if (current.revision !== expectedRevision) throw new RuntimeOperationError("state_conflict");
        if (current.productRecovery?.operationId !== null && current.productRecovery?.operationId !== undefined &&
            productRecovery !== null && productRecovery.operationId !== current.productRecovery.operationId) {
          throw new RuntimeOperationError("state_conflict");
        }
        if (recoveryTransition !== undefined && (current.productRecovery === null || productRecovery !== null ||
            current.productRecovery.operationId !== recoveryTransition.operationId)) throw new RuntimeOperationError("state_conflict");
        if (current.productRecovery !== null && productRecovery === null) {
          if (observedSourceIds === null) throw new Error("Product recovery requires a complete Wallet observation.");
          this.readmitWalletProductState(current, recoveryTransition);
        }
        if (current.cleanupRecovery !== null && cleanupRecovery === null &&
            (observedSourceIds === null || observedSourceIds.length !== 0 || connection.status !== "disconnected")) {
          throw new Error("Wallet cleanup recovery requires a complete empty observation.");
        }
        const revision = nextWalletLocalRevision(current.revision);
        const values = encodeWalletConnectionStorage(connection);
        assertWalletConnectionStorageSize(values, revision);
        const storedChains = storedProductChains(this.#database);
        const supportedChains: ReadonlySet<string> = new Set(storedChains.filter(chainId => this.#configuredChains.has(chainId)));
        for (const chainId of storedChains) {
          const permissions = connection.status === "connected" ? walletAccountPermissions(connection.namespaces, chainId) : [];
          const preference = this.readWalletPreferenceRaw(chainId);
          // A complete source set proves loss even when a pending proposal keeps the public projection unknown.
          const sourceLost = preference.connectionId !== null && observedSourceIds !== null && !observedSourceIds.includes(preference.connectionId);
          const accountLost = preference.account !== null && connection.status === "connected" &&
            (preference.connectionId !== connection.connectionId || !permissions.some((permission) => sameEvmAccountIdentity(permission.account, preference.account!)));
          const selectionRevision = preference.account !== null && (sourceLost || accountLost)
            ? nextWalletLocalRevision(preference.selectionRevision) : preference.selectionRevision;
          if (supportedChains.has(chainId)) {
            for (const { account } of permissions) this.retainWalletAccount(profile.profileId, account);
          }
          if (selectionRevision !== preference.selectionRevision) {
            const invalidated = this.#database.prepare(`UPDATE wallet_account_preference SET connection_id = NULL, account_address = NULL,
              selection_revision = ? WHERE profile_id = ? AND chain_id = ? AND selection_revision = ?`)
              .run(BigInt(selectionRevision), profile.profileId, chainId, BigInt(preference.selectionRevision));
            if (invalidated.changes !== 1) throw new RuntimeOperationError("state_conflict");
          }
        }
        this.#database.prepare("DELETE FROM wallet_namespace_account").run();
        this.#database.prepare("DELETE FROM wallet_namespace").run();
        if (connection.status === "connected") {
          for (const namespace of connection.namespaces) {
            this.#database.prepare(`INSERT INTO wallet_namespace(namespace_key, methods_json, events_json, chains_json)
              VALUES (?, ?, ?, ?)`).run(namespace.key, canonicalJsonStringify(captureCanonicalJson(namespace.methods)),
                canonicalJsonStringify(captureCanonicalJson(namespace.events)), namespace.chains === undefined ? null : canonicalJsonStringify(captureCanonicalJson(namespace.chains)));
            for (const accountId of namespace.accounts) {
              const native = supportedChains.has(walletAccountChain(accountId)) ? parseCaip10EvmAccount(accountId) : null;
              this.#database.prepare(`INSERT INTO wallet_namespace_account(namespace_key, account_id, profile_id, native_chain_id, native_address)
                VALUES (?, ?, ?, ?, ?)`).run(namespace.key, accountId, profile.profileId, native?.chainId ?? null, native?.address ?? null);
            }
          }
        }
        this.#database.prepare("DELETE FROM wallet_revalidation_source").run();
        for (const sourceId of revalidationSourceIds) this.#database.prepare("INSERT INTO wallet_revalidation_source(source_id) VALUES (?)").run(sourceId);
        const result = this.#database.prepare(`UPDATE current_wallet_connection SET
          revision = ?, product_recovery_json = ?, cleanup_recovery_json = ?, status = ?, reason = ?, connection_id = ?, expires_at = ?, session_count = ?, updated_at = ?
          WHERE singleton = 1 AND revision = ?`).run(BigInt(revision), productBytes, cleanupBytes,
            values.status, values.reason, values.connectionId, values.expiresAt, values.sessionCount, updatedAt, BigInt(expectedRevision));
        if (result.changes !== 1) throw new RuntimeOperationError("state_conflict");
        if (recoveryTransition !== undefined) {
          const operation = this.transitionWalletOperation(recoveryTransition);
          if (!isWalletOperationTerminalState(operation.state)) throw new Error("Wallet recovery operation successor must be terminal.");
          if (operation.state === "completed") {
            // The parent may retain an admitted terminal outcome from an earlier committed projection.
            const alreadyPublished = BigInt(operation.result.connectionRevision) <= BigInt(current.revision);
            const publishesCurrent = operation.result.connectionRevision === revision &&
              (operation.result.kind === "connected"
                ? connection.status === "connected" && operation.result.connectionId === connection.connectionId
                : connection.status === "disconnected");
            if (!alreadyPublished && !publishesCurrent) throw new Error("Wallet recovery outcome differs from its committed projection.");
          }
        }
        return readWalletRaw(this.#database);
      });
    } catch (error) { throw storageError(error); }
  }

  private readmitWalletProductState(current: WalletConnectionRecord, recoveryTransition?: WalletOperationTransitionCommand): void {
    if (!hasExactCurrentSqliteStructure(this.#database)) throw new Error("Wallet recovery SQLite structure is unavailable.");
    const profile = readProfileRaw(this.#database);
    if (profile.profileId !== this.#profileId) throw new Error("Wallet recovery profile is unavailable.");
    readOwnerRaw(this.#database);
    const orphan = this.#database.prepare(`SELECT 1 FROM wallet_namespace_account AS w
      WHERE w.profile_id = ? AND w.native_chain_id IS NOT NULL AND NOT EXISTS
      (SELECT 1 FROM account AS a WHERE a.profile_id = w.profile_id AND a.chain_id = w.native_chain_id
        AND a.account_address = w.native_address) LIMIT 1`).get(profile.profileId);
    if (orphan !== undefined) throw new Error("Wallet recovery retained account is unavailable.");
    for (const chainId of storedProductChains(this.#database)) {
      const preference = readWalletPreferenceRaw(this.#database, chainId);
      if (preference.account === null) continue;
      const rows = this.#database.prepare(`${accountSelect}
        WHERE profile_id = ? AND chain_id = ? AND account_address = ? LIMIT 2`)
        .all(profile.profileId, chainId, preference.account.address) as SqliteRow[];
      if (rows.length !== 1 || rows[0] === undefined) throw new Error("Wallet recovery preferred account is unavailable.");
      decodeStoredAccountRecordKey(rows[0]);
    }
    if (current.productRecovery?.operationId !== null && current.productRecovery?.operationId !== undefined) {
      const operation = readWalletRecoveryOperationRaw(this.#database, profile.profileId, current.productRecovery.operationId);
      if (isWalletOperationTerminalState(operation.state)) {
        if (recoveryTransition !== undefined) throw new RuntimeOperationError("state_conflict");
      } else {
        if (recoveryTransition === undefined) throw new Error("Wallet recovery operation successor is unavailable.");
        const successor = parseWalletManagementOperation(recoveryTransition.operation);
        if (!isWalletOperationTerminalState(successor.state)) throw new Error("Wallet recovery operation successor must be terminal.");
        assertWalletOperationTransition(operation as WalletNonterminalManagementOperation, successor);
      }
    }
    this.readActiveWalletOperation();
  }

  private readWalletPreferenceRaw(chainId: EvmChainId): WalletAccountPreference {
    return readWalletPreferenceRaw(this.#database, chainId);
  }

  private readWalletPreference(chainId: EvmChainId): WalletAccountPreference {
    try { return this.#readWithIdentity(() => this.readWalletPreferenceRaw(chainId)); }
    catch (error) { throw storageError(error); }
  }

  private selectWalletAccount(inputValue: WalletSelectAccountInput, cardAdmission?: CardDecisionAdmission): WalletSelectAccountSuccess {
    try {
      const input = walletSelectAccountInputSchema.parse(inputValue);
      if (!this.#configuredChains.has(input.chainId)) throw new RuntimeOperationError("invalid_input");
      return this.#writeWithIdentity(() => {
        const profile = readProfileRaw(this.#database);
        const current = readWalletRaw(this.#database);
        const preference = this.readWalletPreferenceRaw(input.chainId);
        if (current.revision !== input.expectedConnectionRevision || preference.selectionRevision !== input.expectedSelectionRevision ||
            current.connection.status !== "connected" || current.connection.connectionId !== input.connectionId || current.productRecovery !== null || current.cleanupRecovery !== null ||
            current.revalidationSourceIds.includes(input.connectionId)) throw new RuntimeOperationError("state_conflict");
        if (!walletAccountPermissions(current.connection.namespaces, input.chainId).some((permission) => sameEvmAccountIdentity(permission.account, input.account))) {
          throw new WalletOperationError("wallet_account_unavailable");
        }
        const unchanged = preference.connectionId === input.connectionId && preference.account !== null && sameEvmAccountIdentity(preference.account, input.account);
        const selectionRevision = unchanged ? preference.selectionRevision : nextWalletLocalRevision(preference.selectionRevision);
        if (!unchanged) this.#database.prepare(`INSERT INTO wallet_account_preference(profile_id, chain_id, connection_id, account_address, selection_revision)
          VALUES (?, ?, ?, ?, ?) ON CONFLICT(profile_id, chain_id) DO UPDATE SET connection_id = excluded.connection_id,
          account_address = excluded.account_address, selection_revision = excluded.selection_revision`)
          .run(profile.profileId, input.chainId, input.connectionId, input.account.address, BigInt(selectionRevision));
        const success = walletSelectAccountSuccessSchema.parse({connectionId: input.connectionId, connectionRevision: current.revision,
          chainId: input.chainId, account: input.account, selectionRevision});
        if (cardAdmission !== undefined) this.#presentationCardStore.commitDecision(cardAdmission,
          {kind: "wallet_selection", connectionId: success.connectionId, chainId: success.chainId, connectionRevision: success.connectionRevision},
          {kind: "wallet_selection", value: success});
        return success;
      });
    } catch (error) { throw error instanceof WalletOperationError ? error : storageError(error); }
  }

  private prepareWalletReview(requestInput: import("../wallet/contracts.js").WalletReviewRequest, input: WalletReview): WalletPreparedReview {
    const request = walletManagementContracts.review.parseInput(requestInput);
    let review = parseWalletReview(input);
    walletManagementContracts.review.parsePublicSuccess(request, {status: "review", review});
    const snapshots: PresentationSnapshotRecord[] = [];
    // Both initiators and every operation envelope must fit unchanged carriers.
    const reviewFits = (candidate: WalletReview): boolean => {
      const bytes = (value: unknown) => Buffer.byteLength(canonicalJsonStringify(captureCanonicalJson(value)), "utf8");
      const actionFits = walletInitiators.every((initiatedBy) => bytes({review: candidate, initiatedBy}) <= walletOperationInputLimits.actionUtf8Bytes);
      const containingOperation = {contractVersion: "1", domain: "wallet", operationId: candidate.operationId, kind: candidate.kind,
        initiatedBy: [...walletInitiators].sort((a, b) => b.length - a.length)[0], review: candidate,
        state: [...walletOperationStates].sort((a, b) => b.length - a.length)[0], terminationTarget: "cancelled",
        result: {kind: "connected", connectionId: `wallet-session:${"A".repeat(43)}`, connectionRevision: walletLocalRevisionMaximum.toString()},
        failure: walletOperationFailureCodes.map(createWalletFailure).sort((a, b) => bytes(b) - bytes(a))[0],
        peerRefusalCode: 10001};
      return actionFits && bytes(containingOperation) <= persistedOperationJsonLimits.walletBytes;
    };
    if (review.kind === "disconnect" && review.precondition.targetSet.kind === "inline" && !reviewFits(review)) {
      const snapshot = (contractId: WalletTargetSnapshotReference["contractId"], input: CanonicalJson, result: CanonicalJson): WalletTargetSnapshotReference => {
        const candidate = createPresentationSnapshot({contractId, contractVersion: "1", normalizedInput: input, admittedResult: result});
        if (candidate.status !== "available") throw new RuntimeOperationError("runtime_state_unavailable");
        snapshots.push(candidate.value);
        return walletTargetSnapshotReferenceSchema.parse({snapshotId: candidate.value.snapshotId, contractId, contractVersion: "1",
          resultDigest: candidate.value.resultDigest, resultLength: candidate.value.resultBytes.length});
      };
      const targets = walletDisconnectTargetsSchema.parse(review.precondition.targetSet.targets);
      const manifest = walletDisconnectManifestSchema.parse(targets.map((target) => ({sourceId: target.sourceId,
        facts: snapshot("wallet.disconnect_target", {sourceId: target.sourceId}, captureCanonicalJson(target))})));
      const reference = snapshot("wallet.disconnect_targets", {operationId: review.operationId, connectionRevision: review.precondition.connectionRevision}, captureCanonicalJson(manifest));
      const {reviewDigest: _digest, ...withoutDigest} = review;
      const changed = {...withoutDigest, precondition: {connectionRevision: review.precondition.connectionRevision, targetSet: {kind: "snapshot", reference}}};
      review = parseWalletReview({...changed, reviewDigest: walletReviewDigest(changed)});
    }
    if (!reviewFits(review)) throw new RuntimeOperationError("runtime_state_unavailable");
    const prepared = deepFreezeValue({review, input: request});
    this.#preparedWalletReviews.set(prepared, Object.freeze(snapshots));
    return prepared;
  }

  private commitWalletReview(prepared: WalletPreparedReview): WalletReview {
    const snapshots = this.#preparedWalletReviews.get(prepared);
    if (snapshots === undefined) throw new RuntimeOperationError("invalid_input");
    try {
      const result = this.#writeWithIdentity(() => {
        const profile = readProfileRaw(this.#database);
        const current = readWalletRaw(this.#database);
        const review = parseWalletReview(prepared.review);
        if (current.revision !== review.precondition.connectionRevision) throw new RuntimeOperationError("state_conflict");
        for (const snapshot of snapshots) if (this.insertPresentationSnapshot(snapshot).status !== "available") {
          throw new RuntimeOperationError("runtime_state_unavailable");
        }
        const bytes = Buffer.from(canonicalJsonStringify(captureCanonicalJson(review)), "utf8");
        if (bytes.length > persistedOperationJsonLimits.walletBytes) throw new RuntimeOperationError("runtime_state_unavailable");
        this.#database.prepare("INSERT INTO wallet_review(profile_id, operation_id, review_json, input_json) VALUES (?, ?, ?, ?)")
          .run(profile.profileId, review.operationId, bytes, canonicalBytes(captureCanonicalJson(prepared.input)));
        this.#afterWriteCommit(() => { this.#preparedWalletReviews.delete(prepared); });
        return this.readWalletReviewRaw(review);
      });
      return result;
    } catch (error) { throw storageError(error); }
  }

  private getWalletReviewSource(operationIdInput: string): Readonly<{input: import("../wallet/contracts.js").WalletReviewRequest; review: WalletReview}> {
    try { return this.#readWithIdentity(() => {
      const operationId = operationIdSchema.parse(operationIdInput);
      const profile = readProfileRaw(this.#database);
      const inputField = boundedSqlBlob("input_json", "input", walletReviewRequestUtf8Bytes);
      const reviewField = boundedSqlBlob("review_json", "review", persistedOperationJsonLimits.walletBytes);
      const source = readExactStoredRow(() => this.#database.prepare(`SELECT ${inputField.projection()}, ${reviewField.projection()}
        FROM wallet_review WHERE profile_id = ? AND operation_id = ? LIMIT 2`).all(profile.profileId, operationId) as SqliteRow[], row => {
        const inputText = decodeStoredUtf8(inputField.read(row));
        const reviewText = decodeStoredUtf8(reviewField.read(row));
        const input = walletManagementContracts.review.parseInput(JSON.parse(inputText));
        const review = parseWalletReview(JSON.parse(reviewText));
        if (canonicalJsonStringify(captureCanonicalJson(input)) !== inputText || canonicalJsonStringify(captureCanonicalJson(review)) !== reviewText ||
            review.operationId !== operationId) throw new TypeError("Stored Wallet Review does not match its input or operation ID.");
        walletManagementContracts.review.parsePublicSuccess(input, {status: "review", review});
        return Object.freeze({input, review});
      });
      if (source === null) throw new WalletOperationError("wallet_operation_not_found");
      return source;
    }); } catch (error) { throw error instanceof WalletOperationError ? error : storageError(error); }
  }

  private readWalletReviewRaw(input: WalletReview): WalletReview {
    const review = parseWalletReview(input);
    const field = boundedSqlBlob("review_json", "review", persistedOperationJsonLimits.walletBytes);
    const profile = readProfileRaw(this.#database);
    const rows = this.#database.prepare(`SELECT ${field.projection()} FROM wallet_review WHERE profile_id = ? AND operation_id = ? LIMIT 2`)
      .all(profile.profileId, review.operationId) as SqliteRow[];
    if (rows.length !== 1 || rows[0] === undefined) throw new RuntimeOperationError("state_conflict");
    const text = decodeStoredUtf8(field.read(rows[0]));
    const stored = parseWalletReview(JSON.parse(text) as unknown);
    if (canonicalJsonStringify(captureCanonicalJson(stored)) !== text || canonicalJsonStringify(captureCanonicalJson(review)) !== text) {
      throw new RuntimeOperationError("state_conflict");
    }
    return stored;
  }

  private readWalletReview(input: WalletReview): WalletReview {
    try { return this.#readWithIdentity(() => this.readWalletReviewRaw(input)); }
    catch (error) { throw storageError(error); }
  }

  private readWalletReviewTargets(input: Extract<WalletReview, {kind: "disconnect"}>): readonly WalletDisconnectTarget[] {
    try { return this.#readWithIdentity(() => this.#database.transaction(() => {
      const review = this.readWalletReviewRaw(input);
      if (review.kind !== "disconnect") throw new RuntimeOperationError("invalid_input");
      const targetSet = review.precondition.targetSet;
      if (targetSet.kind === "inline") return Object.freeze(walletDisconnectTargetsSchema.parse(targetSet.targets));
      const read = (reference: WalletTargetSnapshotReference, expectedInput: CanonicalJson): unknown => {
        const found = this.readPresentationSnapshot(reference.snapshotId);
        if (found.status !== "available") throw new RuntimeOperationError("runtime_state_unavailable");
        const record = found.value;
        if (record.contractId !== reference.contractId || record.contractVersion !== reference.contractVersion ||
            record.resultDigest !== reference.resultDigest || record.resultBytes.length !== reference.resultLength ||
            decodeStoredUtf8(Buffer.from(record.inputBytes)) !== canonicalJsonStringify(expectedInput)) {
          throw new RuntimeOperationError("state_conflict");
        }
        return JSON.parse(decodeStoredUtf8(Buffer.from(record.resultBytes))) as unknown;
      };
      const manifest = walletDisconnectManifestSchema.parse(read(targetSet.reference,
        {operationId: review.operationId, connectionRevision: review.precondition.connectionRevision}));
      return Object.freeze(walletDisconnectTargetsSchema.parse(manifest.map((entry) => {
        const target = walletDisconnectTargetSchema.parse(read(entry.facts, {sourceId: entry.sourceId}));
        if (target.sourceId !== entry.sourceId) throw new RuntimeOperationError("state_conflict");
        return target;
      })));
    }).deferred()); }
    catch (error) { throw storageError(error); }
  }

  private readWalletOperation(
    operationIdInput: WalletManagementOperation["operationId"],
  ): WalletManagementOperation | null {
    try {
      const operationId = operationIdSchema.parse(operationIdInput);
      return this.#readWithIdentity(() => {
        const profile = readProfileRaw(this.#database);
        return readExactStoredRow(() => this.#database.prepare(`${walletOperationSelect}
          WHERE profile_id = ? AND operation_id = ?`)
          .all(profile.profileId, operationId) as SqliteRow[],
          row => decodeWalletOperationRow(row, profile.profileId));
      });
    } catch (error) { throw storageError(error); }
  }

  private readActiveWalletOperation(): WalletNonterminalManagementOperation | null {
    try {
      return this.#readWithIdentity(() => {
        const profile = readProfileRaw(this.#database);
        const placeholders = walletNonterminalOperationStates.map(() => "?").join(", ");
        const rows = this.#database.prepare(`${walletOperationSelect}
          WHERE profile_id = ? AND state IN (${placeholders}) LIMIT 2`)
          .all(profile.profileId, ...walletNonterminalOperationStates) as SqliteRow[];
        if (rows.length === 0) return null;
        if (rows.length !== 1 || rows[0] === undefined) {
          throw new Error("More than one active wallet operation is stored.");
        }
        const operation = decodeWalletOperationRow(rows[0], profile.profileId);
        if (isWalletOperationTerminalState(operation.state)) {
          throw new Error("Stored active wallet operation is terminal.");
        }
        return operation as WalletNonterminalManagementOperation;
      });
    } catch (error) { throw storageError(error); }
  }

  private createWalletOperation(
    operationInput: WalletNonterminalManagementOperation,
    cardAdmission?: CardDecisionAdmission,
  ): WalletNonterminalManagementOperation {
    try {
      const operation = parseWalletManagementOperation(operationInput);
      if (isWalletOperationTerminalState(operation.state)) {
        throw new TypeError("A created wallet operation must be active.");
      }
      return this.#writeWithIdentity(() => {
        const profile = readProfileRaw(this.#database);
        const existingRows = this.#database.prepare(`${walletOperationSelect}
          WHERE operation_id = ?`).all(operation.operationId) as SqliteRow[];
        if (existingRows.length !== 0) throw new RuntimeOperationError("state_conflict");
        const operationJson = canonicalBytes(operation as unknown as CanonicalJson);
        this.#database.prepare(`INSERT INTO wallet_operation(
          profile_id, operation_id, kind, initiated_by, review_digest,
          connection_revision, state, created_at, action_expires_at, operation_json
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`).run(
          profile.profileId,
          operation.operationId,
          operation.kind,
          operation.initiatedBy,
          operation.review.reviewDigest,
          operation.review.precondition.connectionRevision,
          operation.state,
          operation.review.createdAt,
          operation.review.actionExpiresAt,
          operationJson,
        );
        const rows = this.#database.prepare(`${walletOperationSelect}
          WHERE profile_id = ? AND operation_id = ?`)
          .all(profile.profileId, operation.operationId) as SqliteRow[];
        if (rows.length !== 1 || rows[0] === undefined) {
          throw new Error("Wallet operation persistence failed.");
        }
        const result = decodeWalletOperationRow(rows[0], profile.profileId) as WalletNonterminalManagementOperation;
        if (cardAdmission !== undefined) this.#presentationCardStore.commitDecision(cardAdmission,
          {kind: "wallet", operationId: result.operationId, resultDigest: sha256Bytes(canonicalBytes({status: "review", review: result.review} as unknown as CanonicalJson))});
        return result;
      });
    } catch (error) { throw storageError(error); }
  }

  private transitionWalletOperation(
    commandInput: WalletOperationTransitionCommand,
  ): WalletManagementOperation {
    try {
      const operation = parseWalletManagementOperation(commandInput.operation);
      const operationId = operationIdSchema.parse(commandInput.operationId);
      const reviewDigest = parseHash32(commandInput.reviewDigest);
      const connectionRevision = parseRuntimeRevision(commandInput.connectionRevision);
      const expectedState = walletNonterminalOperationStates.find((state) =>
        state === commandInput.expectedState);
      if (
        expectedState === undefined ||
        operation.operationId !== operationId ||
        operation.review.reviewDigest !== reviewDigest ||
        operation.review.precondition.connectionRevision !== connectionRevision
      ) throw new TypeError("Wallet operation transition identity is invalid.");
      return this.#writeWithIdentity(() => {
        const profile = readProfileRaw(this.#database);
        const currentRows = this.#database.prepare(`${walletOperationSelect}
          WHERE profile_id = ? AND operation_id = ?`)
          .all(profile.profileId, operationId) as SqliteRow[];
        if (currentRows.length !== 1 || currentRows[0] === undefined) {
          throw new RuntimeOperationError("state_conflict");
        }
        const current = decodeWalletOperationRow(currentRows[0], profile.profileId);
        if (isWalletOperationTerminalState(current.state) || current.state !== expectedState) {
          throw new RuntimeOperationError("state_conflict");
        }
        assertWalletOperationTransition(current as WalletNonterminalManagementOperation, operation);
        const update = this.#database.prepare(`UPDATE wallet_operation
          SET state = ?, operation_json = ?
          WHERE profile_id = ? AND operation_id = ? AND review_digest = ?
            AND connection_revision = ? AND state = ?`).run(
          operation.state,
          canonicalBytes(operation as unknown as CanonicalJson),
          profile.profileId,
          operationId,
          reviewDigest,
          connectionRevision,
          expectedState,
        );
        if (update.changes !== 1) throw new RuntimeOperationError("state_conflict");
        const storedRows = this.#database.prepare(`${walletOperationSelect}
          WHERE profile_id = ? AND operation_id = ?`)
          .all(profile.profileId, operationId) as SqliteRow[];
        if (storedRows.length !== 1 || storedRows[0] === undefined) {
          throw new Error("Wallet operation transition persistence failed.");
        }
        return decodeWalletOperationRow(storedRows[0], profile.profileId);
      });
    } catch (error) { throw storageError(error); }
  }

  private readOfficialAssetSnapshot(requireCurrent: boolean): CommittedOfficialAssetSnapshot | undefined {
    try { return this.#readWithIdentity(() => readOfficialAssetSnapshotRaw(this.#database, requireCurrent)); }
    catch (error) { throw storageError(error); }
  }

  private replaceOfficialAssetSnapshot(
    snapshotInput: Parameters<OfficialAssetSnapshotStore["replaceSnapshot"]>[0],
    expectedRevisionInput: Parameters<OfficialAssetSnapshotStore["replaceSnapshot"]>[1],
  ): CommittedOfficialAssetSnapshot {
    try {
      const snapshot = assertRobinhoodOfficialAssetSourceObservation(snapshotInput);
      const expectedRevision = expectedRevisionInput === null
        ? null
        : officialAssetSnapshotRevisionSchema.parse(expectedRevisionInput);
      return this.#writeWithIdentity(() => {
        const current = readOfficialAssetSnapshotRaw(this.#database);
        if ((current?.revision ?? null) !== expectedRevision) {
          throw new RuntimeOperationError("state_conflict");
        }
        const revision = current !== undefined &&
          current.memberSetDigest === snapshot.memberSetDigest &&
          current.candidateListDigest === snapshot.candidateListDigest
          ? current.revision
          : officialAssetSnapshotRevisionSchema.parse(
              randomBytes(officialAssetSnapshotRevisionByteLength).toString("base64url"),
            );
        this.#database.prepare("DELETE FROM robinhood_asset WHERE chain_id = ?")
          .run(snapshot.chainId);
        this.#database.prepare(`INSERT INTO robinhood_asset_snapshot(
          chain_id, source_uri, source_observed_at, raw_response_digest,
          member_set_digest, candidate_list_digest, revision, updated_at
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?)
        ON CONFLICT(chain_id) DO UPDATE SET
          source_uri = excluded.source_uri,
          source_observed_at = excluded.source_observed_at,
          raw_response_digest = excluded.raw_response_digest,
          member_set_digest = excluded.member_set_digest,
          candidate_list_digest = excluded.candidate_list_digest,
          refresh_failed = 0,
          revision = excluded.revision,
          updated_at = excluded.updated_at`)
          .run(
            snapshot.chainId,
            snapshot.sourceUri,
            snapshot.sourceObservedAt,
            snapshot.rawResponseDigest,
            snapshot.memberSetDigest,
            snapshot.candidateListDigest,
            revision,
            snapshot.sourceObservedAt,
          );
        const insert = this.#database.prepare(`INSERT INTO robinhood_asset(
          chain_id, contract_address, asset_uid, asset_status, source_name, source_symbol
        ) VALUES (?, ?, ?, ?, ?, ?)`);
        for (const member of snapshot.members) {
          insert.run(
            snapshot.chainId,
            member.contractAddress,
            member.assetUid,
            member.status,
            member.sourceName ?? null,
            member.sourceSymbol ?? null,
          );
        }
        const stored = readOfficialAssetSnapshotRaw(this.#database);
        if (stored === undefined || stored.revision !== revision) {
          throw new Error("Official asset snapshot persistence failed.");
        }
        return stored;
      });
    } catch (error) { throw storageError(error); }
  }

  private getTokenSelectionStateRaw(
    profileId: ProfileId,
    account: EvmAccountIdentity,
  ): TokenSelectionState | undefined {
    const rows = this.#database.prepare(`${tokenSelectionStateSelect}
      WHERE profile_id = ? AND chain_id = ? AND account_address = ?`)
      .all(profileId, account.chainId, account.address) as SqliteRow[];
    if (rows.length > 1) throw new Error("Token selection state identity is not unique.");
    if (rows[0] === undefined) {
      if (this.#database.prepare("SELECT 1 FROM account_token_selection WHERE profile_id = ? AND chain_id = ? AND account_address = ? LIMIT 1")
        .get(profileId, account.chainId, account.address) !== undefined) throw new Error("Token selection state is unavailable.");
      return undefined;
    }
    if (!this.isAccountRetained(account)) throw new Error("Token selection account is unavailable.");
    return decodeTokenSelectionStateRow(rows[0], profileId);
  }

  private isAccountRetained(accountInput: EvmAccountIdentity): boolean {
    try {
      const account = evmAccountIdentitySchema.parse(accountInput);
      return this.#readWithIdentity(() => {
        const profile = readProfileRaw(this.#database);
        const rows = this.#database.prepare(`${accountSelect}
          WHERE profile_id = ? AND chain_id = ? AND account_address = ?`)
          .all(profile.profileId, account.chainId, account.address) as SqliteRow[];
        if (rows.length > 1) throw new Error("Account identity is not unique.");
        if (rows[0] === undefined) return false;
        decodeStoredAccountRecordKey(rows[0]);
        const chain = this.#database.prepare(`SELECT ${chainIdField.projection()} FROM chain WHERE chain_id = ?`).get(account.chainId) as SqliteRow | undefined;
        if (chain === undefined || chainIdField.read(chain) !== account.chainId) throw new Error("Account chain is unavailable.");
        return true;
      });
    } catch (error) { throw tokenCatalogStorageError(error); }
  }

  private getTokenSelectionState(accountInput: EvmAccountIdentity): TokenSelectionState | undefined {
    try {
      const account = evmAccountIdentitySchema.parse(accountInput);
      return this.#readWithIdentity(() => {
        const profile = readProfileRaw(this.#database);
        return this.getTokenSelectionStateRaw(profile.profileId, account);
      });
    } catch (error) { throw tokenCatalogStorageError(error); }
  }

  private getRetainedInspection(
    asset: TokenSelection["asset"],
    inspectionDigest: ReturnType<typeof parseHash32>,
  ): TokenInspectionSuccess | null {
    const rows = this.#database.prepare(`${tokenInspectionSelect}
      WHERE chain_id = ? AND contract_address = ? AND inspection_digest = ?`)
      .all(asset.chainId, asset.address, inspectionDigest) as SqliteRow[];
    if (rows.length === 0) return null;
    if (rows.length !== 1 || rows[0] === undefined) {
      throw new Error("Token inspection identity is not unique.");
    }
    return decodeInspectionRow(rows[0]);
  }

  private assertTokenContractParents(asset: TokenSelection["asset"]): void {
    for (const table of ["token_contract", "contract"] as const) {
      const row = this.#database.prepare(`SELECT ${chainIdField.projection()}, ${contractAddressField.projection()}
        FROM ${table} WHERE chain_id = ? AND contract_address = ?`).get(asset.chainId, asset.address) as SqliteRow | undefined;
      if (row === undefined || chainIdField.read(row) !== asset.chainId || contractAddressField.read(row) !== asset.address) {
        throw new Error("Token selection asset parent is unavailable.");
      }
    }
  }

  private getTokenSelectionRaw(
    profileId: ProfileId,
    account: EvmAccountIdentity,
    asset: TokenSelection["asset"],
  ): TokenSelectionDetail | undefined {
    const rows = this.#database.prepare(`${tokenSelectionRecordSelect}
      WHERE r.profile_id = ? AND r.chain_id = ? AND r.account_address = ? AND r.token_address = ?`)
      .all(profileId, account.chainId, account.address, asset.address) as SqliteRow[];
    if (rows.length > 1) throw new Error("Token selection identity is not unique.");
    if (rows[0] === undefined) return undefined;
    if (this.getTokenSelectionStateRaw(profileId, account) === undefined) throw new Error("Token selection state is unavailable.");
    this.assertTokenContractParents(asset);
    const stored = decodeTokenSelectionStorageRow(rows[0], profileId);
    return tokenSelectionDetailSchema.parse({
      selection: stored.selection,
      historicalInspection: stored.inspectionDigest === null
        ? null
        : this.getRetainedInspection(asset, stored.inspectionDigest),
    });
  }

  private getTokenSelection(
    accountInput: EvmAccountIdentity,
    assetInput: TokenSelection["asset"],
  ): TokenSelectionDetail | undefined {
    try {
      const account = evmAccountIdentitySchema.parse(accountInput);
      const asset = erc20AssetIdentitySchema.parse(assetInput);
      if (account.chainId !== asset.chainId) throw new TokenCatalogOperationError("invalid_input");
      return this.#readWithIdentity(() => {
        const profile = readProfileRaw(this.#database);
        return this.getTokenSelectionRaw(profile.profileId, account, asset);
      });
    } catch (error) { throw tokenCatalogStorageError(error); }
  }

  private listTokenSelections(input: Readonly<{
    account: EvmAccountIdentity;
    limit: number;
    cursor: TokenSelection["asset"]["address"] | null;
  }>): TokenSelectionPage {
    return this.listTokenSelectionsByAddress({ ...input, includedOnly: false, excludedAddresses: [] });
  }

  private listIncludedTokenSelections(
    input: Parameters<AccountTokenSelectionReadPort["listIncludedForAccount"]>[0],
  ): TokenSelectionPage {
    return this.listTokenSelectionsByAddress({ ...input, includedOnly: true });
  }

  private listTokenSelectionsByAddress(input: Readonly<{
    account: EvmAccountIdentity;
    limit: number;
    cursor: TokenSelection["asset"]["address"] | null;
    includedOnly: boolean;
    excludedAddresses: readonly TokenSelection["asset"]["address"][];
  }>): TokenSelectionPage {
    try {
      const account = evmAccountIdentitySchema.parse(input.account);
      if (!Number.isInteger(input.limit) || input.limit < 1 ||
        input.limit > tokenCatalogContractLimits.listMaximumLimit) {
        throw new TokenCatalogOperationError("invalid_input");
      }
      const cursor = input.cursor === null ? null : erc20AssetIdentitySchema.parse({
        kind: "erc20", chainId: account.chainId, address: input.cursor,
      }).address;
      const excluded = [...new Set(input.excludedAddresses.map((address) =>
        erc20AssetIdentitySchema.parse({ kind: "erc20", chainId: account.chainId, address }).address))];
      const excludedSql = excluded.length === 0
        ? ""
        : ` AND r.token_address NOT IN (${excluded.map(() => "?").join(", ")})`;
      return this.#readWithIdentity(() => {
        const profile = readProfileRaw(this.#database);
        this.getTokenSelectionStateRaw(profile.profileId, account);
        const rows = this.#database.prepare(`${tokenSelectionRecordSelect}
          WHERE r.profile_id = ? AND r.chain_id = ? AND r.account_address = ?
            AND (? = 0 OR r.included IS NOT 0) AND (? IS NULL OR r.token_address > ?)${excludedSql}
          ORDER BY r.token_address LIMIT ?`)
          .all(
            profile.profileId, account.chainId, account.address,
            input.includedOnly ? 1 : 0, cursor, cursor, ...excluded, input.limit + 1,
          ) as SqliteRow[];
        const hasMore = rows.length > input.limit;
        const selections = rows.map((row) => {
          const selection = decodeTokenSelectionRecordRow(row, profile.profileId);
          this.assertTokenContractParents(selection.asset);
          return selection;
        })
          .slice(0, input.limit);
        return Object.freeze({
          selections: Object.freeze(selections),
          nextCursor: hasMore ? selections.at(-1)?.asset.address ?? null : null,
        });
      });
    } catch (error) { throw tokenCatalogStorageError(error); }
  }

  private initializeDefaultTokenSelections(
    input: Parameters<AccountTokenSelectionStore["initializeDefaults"]>[0],
  ): ReturnType<AccountTokenSelectionStore["initializeDefaults"]> {
    try {
      const account = evmAccountIdentitySchema.parse(input.account);
      const snapshotRevision = officialAssetSnapshotRevisionSchema.nullable().parse(input.snapshotRevision);
      if ((account.chainId === productChainId) !== (snapshotRevision !== null) || !this.#configuredChains.has(account.chainId)) {
        throw new RuntimeOperationError("invalid_input");
      }
      const now = parseUtcTimestamp(input.now);
      return this.#writeWithIdentity(() => {
        const profile = readProfileRaw(this.#database);
        const accountRows = this.#database.prepare(`${accountSelect}
          WHERE profile_id = ? AND chain_id = ? AND account_address = ?`)
          .all(profile.profileId, account.chainId, account.address) as SqliteRow[];
        if (accountRows.length !== 1 || accountRows[0] === undefined) {
          throw new RuntimeOperationError("state_conflict");
        }
        decodeStoredAccountRecordKey(accountRows[0]);
        const snapshot = snapshotRevision === null ? undefined : readOfficialAssetSnapshotRaw(this.#database, true);
        if (snapshotRevision !== null && snapshot?.revision !== snapshotRevision) {
          throw new RuntimeOperationError("state_conflict");
        }
        const currentState = this.getTokenSelectionStateRaw(profile.profileId, account);
        if (currentState?.defaultsInitialized === true) {
          return Object.freeze({ state: currentState, selections: Object.freeze([]) });
        }
        const defaults = defaultAssetsForChain(account.chainId);
        if (snapshot === undefined && defaults.length === 0) throw new RuntimeOperationError("state_conflict");
        const missing = defaults.filter((entry, rank) => {
          const asset = erc20AssetIdentitySchema.parse({
            kind: "erc20", chainId: account.chainId, address: entry.contractAddress,
          });
          if (this.getTokenSelectionRaw(profile.profileId, account, asset) !== undefined) return false;
          if (snapshot === undefined) return true;
          const member = findOfficialAssetMember(snapshot, entry.contractAddress);
          if (!isActiveOfficialAsset(member)) return false;
          if (member.assetUid !== defaultStockTokenManifest.assets[rank]?.assetUid) {
            throw new RuntimeOperationError("state_conflict");
          }
          return true;
        });
        if (missing.length !== input.verifiedDefaults.length) {
          throw new RuntimeOperationError("state_conflict");
        }
        let block: StockFactoryVerification["block"] | undefined;
        for (const [index, supplied] of input.verifiedDefaults.entries()) {
          const expected = missing[index]!;
          if (supplied.asset.kind !== "erc20" || supplied.asset.chainId !== account.chainId ||
              supplied.asset.address !== expected.contractAddress) throw new RuntimeOperationError("state_conflict");
          if (snapshot === undefined) {
            if (supplied.verification !== null) throw new RuntimeOperationError("state_conflict");
            continue;
          }
          const parsed = stockFactoryVerificationSchema.safeParse(supplied.verification);
          if (!parsed.success) throw new RuntimeOperationError("state_conflict");
          const proof = parsed.data;
          const member = findOfficialAssetMember(snapshot, expected.contractAddress);
          if (proof.assetUid !== member?.assetUid || proof.contractAddress !== expected.contractAddress ||
              proof.block.chainId !== account.chainId || (block !== undefined &&
              (block.blockHash !== proof.block.blockHash || block.blockNumber !== proof.block.blockNumber ||
               block.blockTimestamp !== proof.block.blockTimestamp))) throw new RuntimeOperationError("state_conflict");
          block = proof.block;
        }
        const stateRevision = tokenSelectionSetRevisionSchema.parse(
          randomBytes(tokenCatalogContractLimits.selectionRevisionBytes).toString("base64url"),
        );
        if (currentState === undefined) {
          this.#database.prepare(`INSERT INTO account_token_selection_state(
            profile_id, chain_id, account_address, revision, defaults_initialized, created_at, updated_at
          ) VALUES (?, ?, ?, ?, 1, ?, ?)`)
            .run(profile.profileId, account.chainId, account.address, stateRevision, now, now);
        } else {
          const update = this.#database.prepare(`UPDATE account_token_selection_state
            SET revision = ?, defaults_initialized = 1, updated_at = ?
            WHERE profile_id = ? AND chain_id = ? AND account_address = ?
              AND revision = ? AND defaults_initialized = 0`)
            .run(
              stateRevision, now, profile.profileId, account.chainId, account.address,
              currentState.revision,
            );
          if (update.changes !== 1) throw new RuntimeOperationError("state_conflict");
        }
        const selections: TokenSelection[] = [];
        for (const item of input.verifiedDefaults) {
          this.#database.prepare(`INSERT INTO contract(chain_id, contract_address) VALUES (?, ?)
            ON CONFLICT(chain_id, contract_address) DO NOTHING`).run(account.chainId, item.asset.address);
          this.#database.prepare(`INSERT INTO token_contract(chain_id, contract_address) VALUES (?, ?)
            ON CONFLICT(chain_id, contract_address) DO NOTHING`).run(account.chainId, item.asset.address);
          const revision = tokenSelectionRevisionSchema.parse(
            randomBytes(tokenCatalogContractLimits.selectionRevisionBytes).toString("base64url"),
          );
          this.#database.prepare(`INSERT INTO account_token_selection(
            profile_id, chain_id, account_address, token_address, included, revision, created_at, updated_at
          ) VALUES (?, ?, ?, ?, 1, ?, ?, ?)`)
            .run(profile.profileId, account.chainId, account.address, item.asset.address, revision, now, now);
          const stored = this.getTokenSelectionRaw(profile.profileId, account, item.asset);
          if (stored === undefined || !stored.selection.included) {
            throw new Error("Default token selection persistence failed.");
          }
          selections.push(stored.selection);
        }
        const state = this.getTokenSelectionStateRaw(profile.profileId, account);
        if (state === undefined || !state.defaultsInitialized || state.revision !== stateRevision) {
          throw new Error("Default token selection state persistence failed.");
        }
        return deepFreezeValue({ state, selections });
      });
    } catch (error) { throw tokenCatalogStorageError(error); }
  }

  private assertCurrentWalletConnection(
    account: EvmAccountIdentity,
    expectedRevision: RuntimeRevision,
  ): void {
    const current = readWalletRaw(this.#database);
    if (
      current.revision !== expectedRevision ||
      current.connection.status !== "connected" ||
      !walletAccountPermissions(current.connection.namespaces, account.chainId).some((permission) => sameEvmAccountIdentity(permission.account, account))
    ) throw new RuntimeOperationError("state_conflict");
  }

  private prepareTokenReviewSource(inputValue: TokenSelectionReviewRequest, resultValue: TokenSelectionReviewResult): PreparedTokenSelectionReview {
    const contract = tokenCatalogApplicationContracts.selectionChangeReview;
    const input = contract.parseInput(inputValue);
    const result = contract.parsePublicSuccess(input, resultValue);
    if (canonicalBytes(captureCanonicalJson(input)).length > presentationSnapshotLimits.inputBytes ||
        canonicalBytes(captureCanonicalJson(result)).length > persistedOperationJsonLimits.tokenSelectionBytes) {
      throw new TokenCatalogOperationError("result_too_large");
    }
    const prepared = deepFreezeValue({input, result});
    this.#preparedTokenReviews.add(prepared);
    return prepared;
  }

  private commitTokenReviewSource(prepared: PreparedTokenSelectionReview): TokenSelectionReviewResult {
    if (!this.#preparedTokenReviews.has(prepared)) throw new TokenCatalogOperationError("invalid_input");
    try {
      const result = this.#writeWithIdentity(() => {
        const profile = readProfileRaw(this.#database);
        const contract = tokenCatalogApplicationContracts.selectionChangeReview;
        const input = contract.parseInput(prepared.input);
        const result = contract.parsePublicSuccess(input, prepared.result);
        const inputBytes = canonicalBytes(captureCanonicalJson(input));
        const resultBytes = canonicalBytes(captureCanonicalJson(result));
        if (inputBytes.length > presentationSnapshotLimits.inputBytes || resultBytes.length > persistedOperationJsonLimits.tokenSelectionBytes) {
          throw new TokenCatalogOperationError("result_too_large");
        }
        this.#database.prepare("INSERT INTO token_selection_review(profile_id, operation_id, input_json, result_json) VALUES (?, ?, ?, ?)")
          .run(profile.profileId, result.review.operationId, inputBytes, resultBytes);
        this.#afterWriteCommit(() => { this.#preparedTokenReviews.delete(prepared); });
        return this.readTokenReviewSourceRaw(result.review.operationId).result;
      });
      return result;
    } catch (error) { throw tokenCatalogStorageError(error); }
  }

  private readTokenReviewSourceRaw(operationIdInput: string): TokenSelectionReviewSource {
    const operationId = operationIdSchema.parse(operationIdInput);
    const profile = readProfileRaw(this.#database);
    const inputField = boundedSqlBlob("input_json", "input", presentationSnapshotLimits.inputBytes);
    const resultField = boundedSqlBlob("result_json", "result", persistedOperationJsonLimits.tokenSelectionBytes);
    const source = readExactStoredRow(() => this.#database.prepare(`SELECT ${inputField.projection()}, ${resultField.projection()} FROM token_selection_review
      WHERE profile_id = ? AND operation_id = ? LIMIT 2`).all(profile.profileId, operationId) as SqliteRow[], row => {
      const inputText = decodeStoredUtf8(inputField.read(row));
      const resultText = decodeStoredUtf8(resultField.read(row));
      const contract = tokenCatalogApplicationContracts.selectionChangeReview;
      const input = contract.parseInput(JSON.parse(inputText));
      const result = contract.parsePublicSuccess(input, JSON.parse(resultText));
      if (canonicalJsonStringify(captureCanonicalJson(input)) !== inputText || canonicalJsonStringify(captureCanonicalJson(result)) !== resultText ||
          result.review.operationId !== operationId) throw new TypeError("Stored token Review does not match its input or operation ID.");
      return Object.freeze({input, result});
    });
    if (source === null) throw new TokenCatalogOperationError("token_operation_not_found");
    return source;
  }

  private readTokenReviewSource(operationId: string): TokenSelectionReviewSource {
    try { return this.#readWithIdentity(() => this.readTokenReviewSourceRaw(operationId)); }
    catch (error) { throw tokenCatalogStorageError(error); }
  }

  private readTokenSelectionOperation(
    operationIdInput: TokenCatalogOperation["operationId"],
  ): TokenCatalogOperation | null {
    try {
      const operationId = operationIdSchema.parse(operationIdInput);
      return this.#readWithIdentity(() => {
        const profile = readProfileRaw(this.#database);
        return readExactStoredRow(() => this.#database.prepare(`${tokenSelectionOperationSelect}
          WHERE profile_id = ? AND operation_id = ?`)
          .all(profile.profileId, operationId) as SqliteRow[],
          row => decodeTokenSelectionOperationRow(row, profile.profileId));
      });
    } catch (error) { throw tokenCatalogStorageError(error); }
  }

  private applyTokenSelectionChange(
    input: TokenSelectionActionCommand,
  ): ReturnType<TokenCatalogStore["applySelectionChange"]> {
    try {
      const action = tokenSelectionDirectActionSchema.parse(input.action);
      const account = evmAccountIdentitySchema.parse(action.review.target.account);
      const asset = erc20AssetIdentitySchema.parse(action.review.target.asset);
      const accountTarget = action.review.precondition.accountTarget;
      const expectedConnectionRevision = accountTarget.kind === "active_wallet"
        ? parseWalletLocalRevision(input.walletAdmission?.connectionRevision)
        : null;
      if (accountTarget.kind === "active_wallet" && (input.walletAdmission === null ||
          canonicalJsonStringify(captureCanonicalJson(accountTarget.permission)) !== canonicalJsonStringify(captureCanonicalJson(input.walletAdmission.permission)) ||
          !sameEvmAccountIdentity(walletBoundAccountReferenceSchema.parse(accountTarget.permission).account, account))) {
        throw new TokenCatalogOperationError("state_conflict");
      }
      if (accountTarget.kind === "address" && input.walletAdmission !== null) throw new TokenCatalogOperationError("invalid_input");
      const revision = tokenSelectionRevisionSchema.parse(input.selectionRevision);
      const stateRevision = tokenSelectionSetRevisionSchema.parse(input.selectionSetRevision);
      const completedAt = parseUtcTimestamp(input.completedAt);
      const inspection = input.inspection === null
        ? null
        : tokenInspectionSuccessSchema.parse(input.inspection);
      const verification = input.officialVerification === null
        ? null
        : stockFactoryVerificationSchema.parse(input.officialVerification);
      return this.#writeWithIdentity(() => {
        const profile = readProfileRaw(this.#database);
        const existingRows = this.#database.prepare(`${tokenSelectionOperationSelect}
          WHERE operation_id = ?`).all(action.review.operationId) as SqliteRow[];
        if (existingRows.length > 0) {
          if (existingRows.length !== 1 || existingRows[0] === undefined) {
            throw new Error("Token selection operation identity is not unique.");
          }
          const existing = decodeTokenSelectionOperationRow(existingRows[0], profile.profileId);
          if (
            existing.kind !== action.review.kind ||
            canonicalJsonStringify(existing.review as unknown as CanonicalJson) !==
              canonicalJsonStringify(action.review as unknown as CanonicalJson)
          ) throw new TokenCatalogOperationError("state_conflict");
          return existing;
        }
        if (!this.#configuredChains.has(account.chainId)) throw new TokenCatalogOperationError("invalid_input");

        if (expectedConnectionRevision !== null) {
          this.assertCurrentWalletConnection(account, expectedConnectionRevision);
          const current = readWalletRaw(this.#database);
          if (current.connection.status !== "connected" || accountTarget.kind !== "active_wallet" ||
              current.connection.connectionId !== accountTarget.permission.connectionId) throw new TokenCatalogOperationError("state_conflict");
        }
        let state = this.getTokenSelectionStateRaw(profile.profileId, account);
        if ((state?.revision ?? null) !== action.review.precondition.selectionSetRevision) {
          throw new TokenCatalogOperationError("token_selection_revision_changed");
        }
        if (stateRevision === state?.revision) throw new TokenCatalogOperationError("state_conflict");
        const current = this.getTokenSelectionRaw(profile.profileId, account, asset);
        if (
          canonicalJsonStringify((current?.selection ?? null) as unknown as CanonicalJson) !==
            canonicalJsonStringify(
              action.review.precondition.previousSelection as unknown as CanonicalJson,
            )
        ) throw new TokenCatalogOperationError("token_selection_revision_changed");

        let preparedInspection: Readonly<{
          inspection: TokenInspectionSuccess;
          digest: ReturnType<typeof parseHash32>;
          bytes: Buffer;
        }> | null = null;
        if (action.review.kind === "add") {
          if (inspection === null) throw new TokenCatalogOperationError("invalid_input");
          const expected = action.review.fixedEvidence.officialSnapshotRevision;
          const snapshot = expected === null ? undefined : readOfficialAssetSnapshotRaw(this.#database, true);
          if (expected !== null && snapshot?.revision !== expected) throw new RuntimeOperationError("state_conflict");
          const member = snapshot === undefined ? null : findOfficialAssetMember(snapshot, asset.address) ?? null;
          const projection = createTokenAdditionReviewProjection({
            inspection,
            officialSnapshotRevision: expected,
            officialMember: member,
            officialVerification: verification,
          });
          if (
            canonicalJsonStringify(projection as unknown as CanonicalJson) !==
              canonicalJsonStringify({
                decision: action.review.decision,
                fixedEvidence: action.review.fixedEvidence,
              } as unknown as CanonicalJson)
          ) throw new RuntimeOperationError("state_conflict");
          if (current?.selection.included === true) {
            throw new TokenCatalogOperationError("token_selection_already_included");
          }
          const bytes = canonicalBytes(inspection as unknown as CanonicalJson);
          if (bytes.length > tokenInspectionPersistenceLimits.resultBytes) {
            throw new TokenCatalogOperationError("result_too_large");
          }
          preparedInspection = Object.freeze({
            inspection,
            digest: tokenInspectionDigest(inspection),
            bytes,
          });
        } else {
          if (inspection !== null || verification !== null) {
            throw new TokenCatalogOperationError("invalid_input");
          }
          const previous = action.review.precondition.previousSelection;
          if (previous === null || !previous.included || current === undefined) {
            throw new TokenCatalogOperationError("token_selection_not_included");
          }
        }

        const nextSelection = tokenSelectionSchema.parse({
          account,
          asset,
          included: action.review.kind === "add",
          revision,
          createdAt: current?.selection.createdAt ?? completedAt,
          updatedAt: completedAt,
        });
        const operationSelection = tokenSelectionDetailSchema.parse({
          selection: nextSelection,
          historicalInspection: action.review.kind === "add"
            ? preparedInspection?.inspection
            : null,
        });
        const operation = parseTokenCatalogOperation({
          contractVersion: "1",
          domain: "token_selection",
          operationId: action.review.operationId,
          kind: action.review.kind,
          initiatedBy: action.initiatedBy,
          review: action.review,
          state: "completed",
          completedAt,
          result: {
            outcome: action.review.kind === "add" ? "selection_added" : "selection_removed",
            selectionSetRevision: stateRevision,
            selection: operationSelection,
          },
        });
        const operationBytes = canonicalBytes(operation as unknown as CanonicalJson);
        if (
          action.review.kind === "add" &&
          operationBytes.length > persistedOperationJsonLimits.tokenSelectionBytes
        ) throw new TokenCatalogOperationError("result_too_large");

        if (action.review.kind === "add") {
          const prepared = preparedInspection;
          if (prepared === null) throw new Error("Token inspection preparation is unavailable.");
          this.#database.prepare(`INSERT INTO account(profile_id, chain_id, account_address)
            VALUES (?, ?, ?) ON CONFLICT(profile_id, chain_id, account_address) DO NOTHING`)
            .run(profile.profileId, account.chainId, account.address);
          const accountRows = this.#database.prepare(`${accountSelect}
            WHERE profile_id = ? AND chain_id = ? AND account_address = ?`)
            .all(profile.profileId, account.chainId, account.address) as SqliteRow[];
          if (accountRows.length !== 1 || accountRows[0] === undefined) {
            throw new Error("Account persistence failed.");
          }
          decodeStoredAccountRecordKey(accountRows[0]);
          this.#database.prepare(`INSERT INTO contract(chain_id, contract_address) VALUES (?, ?)
            ON CONFLICT(chain_id, contract_address) DO NOTHING`).run(asset.chainId, asset.address);
          this.#database.prepare(`INSERT INTO token_contract(chain_id, contract_address) VALUES (?, ?)
            ON CONFLICT(chain_id, contract_address) DO NOTHING`).run(asset.chainId, asset.address);
          const inspectionRows = this.#database.prepare(`${tokenInspectionSelect}
            WHERE chain_id = ? AND contract_address = ? AND inspection_digest = ?`)
            .all(asset.chainId, asset.address, prepared.digest) as SqliteRow[];
          if (inspectionRows.length === 0) {
            const entries = readTokenInspectionRetentionEntries(this.#database);
            const victims = selectTokenInspectionRetentionVictims(entries, {
              chainId: asset.chainId,
              contractAddress: asset.address,
              inspectionDigest: prepared.digest,
              byteLength: prepared.bytes.length,
            });
            const removeInspection = this.#database.prepare(`DELETE FROM token_contract_inspection
              WHERE chain_id = ? AND contract_address = ? AND inspection_digest = ?`);
            for (const victim of victims) {
              const removed = removeInspection.run(
                victim.chainId,
                victim.contractAddress,
                victim.inspectionDigest,
              );
              if (removed.changes !== 1) {
                throw new Error("Token inspection retention changed during mutation.");
              }
            }
            this.#database.prepare(`INSERT INTO token_contract_inspection(
              chain_id, contract_address, inspection_digest, result_bytes
            ) VALUES (?, ?, ?, ?)`).run(
              asset.chainId,
              asset.address,
              prepared.digest,
              prepared.bytes,
            );
          } else if (
            inspectionRows.length !== 1 ||
            inspectionRows[0] === undefined ||
            Buffer.compare(inspectionResultField.read(inspectionRows[0]), prepared.bytes) !== 0
          ) {
            throw new Error("Token inspection digest collision detected.");
          } else {
            decodeInspectionRow(inspectionRows[0]);
          }
          if (state === undefined) {
            this.#database.prepare(`INSERT INTO account_token_selection_state(
              profile_id, chain_id, account_address, revision, defaults_initialized, created_at, updated_at
            ) VALUES (?, ?, ?, ?, 0, ?, ?)`).run(
              profile.profileId,
              account.chainId,
              account.address,
              stateRevision,
              completedAt,
              completedAt,
            );
          }
          this.#database.prepare(`INSERT INTO account_token_selection(
            profile_id, chain_id, account_address, token_address, inspection_digest,
            included, revision, created_at, updated_at
          ) VALUES (?, ?, ?, ?, ?, 1, ?, ?, ?)
          ON CONFLICT(profile_id, chain_id, account_address, token_address) DO UPDATE SET
            inspection_digest = excluded.inspection_digest,
            included = 1, revision = excluded.revision, updated_at = excluded.updated_at`)
            .run(
              profile.profileId,
              account.chainId,
              account.address,
              asset.address,
              prepared.digest,
              revision,
              completedAt,
              completedAt,
            );
        } else {
          const previous = action.review.precondition.previousSelection;
          if (previous === null || current === undefined) throw new Error("Token removal state is unavailable.");
          const removal = this.#database.prepare(`UPDATE account_token_selection
            SET included = 0, revision = ?, updated_at = ?
            WHERE profile_id = ? AND chain_id = ? AND account_address = ?
              AND token_address = ? AND revision = ? AND included = 1`)
            .run(
              revision,
              completedAt,
              profile.profileId,
              account.chainId,
              account.address,
              asset.address,
              previous.revision,
            );
          if (removal.changes !== 1) {
            throw new TokenCatalogOperationError("token_selection_revision_changed");
          }
        }

        if (state !== undefined) {
          const stateUpdate = this.#database.prepare(`UPDATE account_token_selection_state
            SET revision = ?, updated_at = ?
            WHERE profile_id = ? AND chain_id = ? AND account_address = ? AND revision = ?`)
            .run(
              stateRevision,
              completedAt,
              profile.profileId,
              account.chainId,
              account.address,
              state.revision,
            );
          if (stateUpdate.changes !== 1) throw new RuntimeOperationError("state_conflict");
        }
        state = this.getTokenSelectionStateRaw(profile.profileId, account);
        const stored = this.getTokenSelectionRaw(profile.profileId, account, asset);
        if (
          state?.revision !== stateRevision ||
          stored === undefined ||
          canonicalJsonStringify(stored.selection as unknown as CanonicalJson) !==
            canonicalJsonStringify(nextSelection as unknown as CanonicalJson) ||
          (action.review.kind === "add" && (
            stored.historicalInspection === null ||
            tokenInspectionDigest(stored.historicalInspection) !== preparedInspection?.digest
          ))
        ) throw new Error("Token selection persistence postcondition failed.");
        this.#database.prepare(`INSERT INTO token_selection_operation(
          profile_id, operation_id, kind, initiated_by, review_digest,
          chain_id, account_address, token_address, operation_json
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`).run(
          profile.profileId,
          operation.operationId,
          operation.kind,
          operation.initiatedBy,
          operation.review.reviewDigest,
          account.chainId,
          account.address,
          asset.address,
          operationBytes,
        );
        const storedRows = this.#database.prepare(`${tokenSelectionOperationSelect}
          WHERE profile_id = ? AND operation_id = ?`)
          .all(profile.profileId, operation.operationId) as SqliteRow[];
        if (storedRows.length !== 1 || storedRows[0] === undefined) {
          throw new Error("Token selection operation persistence failed.");
        }
        const committed = decodeTokenSelectionOperationRow(storedRows[0], profile.profileId);
        if (input.cardAdmission !== undefined) this.#presentationCardStore.commitDecision(input.cardAdmission,
          {kind: "token_selection", operationId: committed.operationId,
            resultDigest: sha256Bytes(canonicalBytes({review: committed.review} as unknown as CanonicalJson))}, {kind: "operation"});
        return committed;
      });
    } catch (error) { throw tokenCatalogStorageError(error); }
  }

}
