import { createHash } from "node:crypto";

import { Ajv2020 } from "ajv/dist/2020.js";
import { describe, expect, expectTypeOf, it } from "vitest";
import { z } from "zod";

import {assertContractAnalysisForTarget, contractAnalysisSchema} from "../../src/intelligence/analysis-contract.js";
import {canonicalJsonStringify, captureCanonicalJson, getCapabilityDefinitionSnapshot, parseCapabilitySuccess, parseHash32, parseUtcTimestamp, type CanonicalJson} from "../../src/core/index.js";
import {chainAnchorSchema} from "../../src/evm/primitives.js";
import {erc20AssetIdentitySchema} from "../../src/evm/amounts.js";
import {tokenStandardObservationResultSchema} from "../../src/evm/token-standards.js";
import { internalResponseLimitBytes } from "../../src/runtime/http-limits.js";
import { officialAssetSnapshotRevisionSchema } from "../../src/registry/index.js";
import { officialAssetErrorDefinitions } from "../../src/registry/error-definitions.js";
import {
  createTokenAdditionReviewProjection,
  parseTokenSelectionReview,
  tokenCatalogApplicationContracts,
  tokenCatalogCapabilityIds,
  tokenCatalogContractLimits,
  tokenCatalogContractProjection,
  tokenCatalogContractProjectionDigest,
  tokenCatalogErrorDefinitions,
  tokenCatalogInterfaceErrorMappingDefinitions,
  tokenCatalogOperationIdSchema,
  tokenCatalogOperationSchema,
  tokenInspectCapability,
  tokenSelectionReviewDigest,
  tokenInspectionDataSchema,
  tokenInspectionInputSchema,
  tokenInspectionSuccessSchema,
  tokenOfficialSelectionEvidenceSchema,
  tokenSelectionDirectActionSchema,
  tokenSelectionDetailSchema,
  tokenSelectionRevisionSchema,
  tokenSelectionSchema,
  tokenSelectionSetRevisionSchema,
  type TokenCatalogOperation,
  type TokenCatalogOperationVariant,
  type TokenInspectionSuccess,
  type TokenSelection,
  type TokenSelectionReview,
} from "../../src/token-catalog/index.js";
import { createInspectionSuccess, createTokenOperation, walletAddress } from "./harness.js";
import {WalletOperationError} from "../../src/wallet/operation-error.js";
import {
  changeUnavailableOwnerReason,
  createExactResolvedAnalysis,
  reversedDeclaredFunctions,
  validContractAnalysisClaimMutations,
} from "../core/contract-analysis-fixtures.js";

const asset = erc20AssetIdentitySchema.parse({
  kind: "erc20",
  chainId: "eip155:4663",
  address: `0x${"12".repeat(20)}`,
});

const operationId = "A".repeat(43);
const revisionA = Buffer.alloc(16, 1).toString("base64url");
const snapshotRevision = officialAssetSnapshotRevisionSchema.parse(
  Buffer.alloc(16, 3).toString("base64url"),
);
const createdAt = parseUtcTimestamp("2026-07-18T00:00:03.000Z");
const actionExpiresAt = parseUtcTimestamp("2026-07-18T00:05:03.000Z");
const account = Object.freeze({ chainId: asset.chainId, address: walletAddress });
const addressTarget = Object.freeze({ kind: "address" as const, address: walletAddress });
const activeTarget = Object.freeze({ kind: "active_wallet" as const });

const independentCanonicalJson = (value: unknown): string => {
  if (value === null || typeof value === "string" || typeof value === "boolean") {
    return JSON.stringify(value);
  }
  if (typeof value === "number" && Number.isFinite(value)) return JSON.stringify(value);
  if (Array.isArray(value)) return `[${value.map(independentCanonicalJson).join(",")}]`;
  if (typeof value === "object") {
    const entries = Object.entries(value as Record<string, unknown>)
      .sort(([left], [right]) => left < right ? -1 : left > right ? 1 : 0);
    return `{${entries.map(([key, entry]) =>
      `${JSON.stringify(key)}:${independentCanonicalJson(entry)}`).join(",")}}`;
  }
  throw new TypeError("Unsupported test canonical JSON value.");
};

const canonicalOutputSchema = (schema: z.ZodType): string =>
  independentCanonicalJson(JSON.parse(JSON.stringify(z.toJSONSchema(schema, {
    target: "draft-2020-12",
    unrepresentable: "throw",
    io: "output",
  }))) as CanonicalJson);

const sha256 = (value: string): string =>
  createHash("sha256").update(value, "utf8").digest("hex");

const selectionFor = (
  inspection: TokenInspectionSuccess,
  revision = revisionA,
): TokenSelection => ({
  account: { chainId: inspection.data.asset.chainId, address: walletAddress },
  asset: inspection.data.asset,
  included: true,
  revision,
  createdAt,
  updatedAt: createdAt,
});

const selectionPageEntries = (count: number): readonly TokenSelection[] => {
  const chainId = `eip155:${"9".repeat(32)}`;
  const accountAddress = `0x${"f".repeat(40)}`;
  const timestamp = "9999-12-31T23:59:59.999Z";
  return Array.from({ length: count }, (_, index) => tokenSelectionSchema.parse({
    account: { chainId, address: accountAddress },
    asset: {
      kind: "erc20",
      chainId,
      address: `0x${(index + 1).toString(16).padStart(40, "0")}`,
    },
    included: index % 2 === 0,
    revision: Buffer.alloc(16, index + 1).toString("base64url"),
    createdAt: timestamp,
    updatedAt: timestamp,
  }));
};

type AdditionReview = Extract<TokenSelectionReview, { readonly kind: "add" }>;

const additionReviewFor = (
  inspection: TokenInspectionSuccess,
  officialEvidence: AdditionReview["fixedEvidence"]["officialEvidence"] = null,
): AdditionReview => {
  const projection = officialEvidence === null
    ? createTokenAdditionReviewProjection({
        inspection,
        officialSnapshotRevision: snapshotRevision,
        officialMember: null,
        officialVerification: null,
      })
    : {
        decision: {
          name: inspection.data.metadata.name.status === "available"
            ? { status: "available" as const, value: inspection.data.metadata.name.value }
            : { status: "unavailable" as const, reason: inspection.data.metadata.name.reason },
          symbol: inspection.data.metadata.symbol.status === "available"
            ? { status: "available" as const, value: inspection.data.metadata.symbol.value }
            : { status: "unavailable" as const, reason: inspection.data.metadata.symbol.reason },
          officialClassification: "official" as const,
          warningCodes: [],
        },
        fixedEvidence: {
          inspectionBlock: inspection.data.analysis.block,
          officialSnapshotRevision: snapshotRevision,
          officialEvidence,
        },
      };
  const withoutDigest = {
    contractVersion: "1" as const,
    domain: "token_selection" as const,
    operationId,
    kind: "add" as const,
    createdAt,
    actionExpiresAt,
    target: { account, asset: inspection.data.asset },
    precondition: {
      accountTarget: { kind: "active_wallet" as const, permission: {connectionId: "wallet-session:" + "A".repeat(43), account, requiredMethods: [], permissionRevision: "1"} },
      previousSelection: null,
      selectionSetRevision: null,
    },
    ...projection,
  };
  return parseTokenSelectionReview({
    ...withoutDigest,
    reviewDigest: tokenSelectionReviewDigest(withoutDigest),
  }) as AdditionReview;
};

const withReviewDigest = (review: object) => {
  const { reviewDigest: _digest, ...withoutDigest } = review as Record<string, unknown>;
  return { ...withoutDigest, reviewDigest: tokenSelectionReviewDigest(withoutDigest) };
};

describe("token catalog contracts", () => {
  it("preserves the independent token inspection schema projections", () => {
    for (const [schema, expectedBytes, expectedDigest] of [
      [
        tokenInspectionDataSchema,
        15_163,
        "f562b1fc6173ca8bf9aba254bdcc26a49f3b4e3cff90d51b69a204d525e7bf0b",
      ],
      [
        tokenInspectionSuccessSchema,
        22_109,
        "6e509d7284f3672524ab93204b3caa626b082d55935709d77d1d028790ea109a",
      ],
    ] as const) {
      const canonical = canonicalOutputSchema(schema);
      expect(Buffer.byteLength(canonical, "utf8")).toBe(expectedBytes);
      expect(sha256(canonical)).toBe(expectedDigest);
    }
  });

  it("projects each token contract's initial owner version without a global authority", () => {
    const inspectionContract = getCapabilityDefinitionSnapshot(tokenInspectCapability);
    const applicationVersions = Object.fromEntries(
      Object.values(tokenCatalogApplicationContracts).map((contract) => [
        contract.capabilityId,
        contract.contractVersion,
      ]),
    );
    expect(inspectionContract).toMatchObject({
      capabilityId: "token.inspect",
      contractVersion: "1",
    });
    expect(tokenCatalogCapabilityIds).toEqual([
      "token.add_selection",
      "token.inspect",
      "token.operation",
      "token.remove_selection",
      "token.selection",
      "token.selection_change_review",
      "token.selections",
    ]);
    expect(applicationVersions).toEqual({
      "token.add_selection": "1",
      "token.operation": "1",
      "token.remove_selection": "1",
      "token.selection": "1",
      "token.selection_change_review": "1",
      "token.selections": "1",
    });
    expect(tokenCatalogContractProjection.contractVersion).toBe("1");
    expect(tokenCatalogContractProjection.inspection).toEqual(inspectionContract);
    expect(Object.fromEntries(tokenCatalogContractProjection.applications.map((contract) => [
      contract.capabilityId,
      contract.contractVersion,
    ]))).toEqual(applicationVersions);
    expect(tokenCatalogContractProjection.initiators).toEqual(["cli", "mcp_app"]);
    expect(tokenCatalogContractProjection.operationKinds).toEqual(["add", "remove"]);
    expect(tokenCatalogContractProjection.operationStates).toEqual(["completed"]);
    expect(tokenCatalogContractProjection.digestVersions).toEqual({
      inspection: "1",
      review: "1",
    });
    expect(tokenCatalogContractProjectionDigest).toMatch(/^0x[0-9a-f]{64}$/u);
    expect(Object.isFrozen(tokenCatalogContractProjection)).toBe(true);
    expect(tokenCatalogErrorDefinitions).toContainEqual({
      code: "token_total_supply_reverted",
      category: "domain",
      message: "The token contract reverted the required totalSupply call.",
      retryable: false,
    });
    expect(tokenCatalogInterfaceErrorMappingDefinitions).toContainEqual({
      code: "token_total_supply_reverted",
      httpStatus: 422,
      problemTitle: "Token total supply reverted",
      cliExitCode: 3,
    });
    expect(getCapabilityDefinitionSnapshot(tokenInspectCapability).failureCodes)
      .toContain("token_total_supply_reverted");
    expect(tokenCatalogApplicationContracts.addSelection.failureCodes)
      .toContain("token_total_supply_reverted");
    expect(officialAssetErrorDefinitions).toEqual([
      {
        code: "official_asset_response_unavailable",
        category: "transport",
        message: "A complete official asset response was not obtained.",
        retryable: true,
      },
      {
        code: "official_asset_response_too_large",
        category: "domain",
        message: "The official asset response exceeds the supported size.",
        retryable: false,
      },
      {
        code: "factory_identity_mismatch",
        category: "source",
        message: "The StockFactory deployment identity did not match the admitted identity.",
        retryable: false,
      },
      {
        code: "token_code_missing",
        category: "source",
        message: "No runtime code was found at the mapped token address.",
        retryable: false,
      },
      {
        code: "token_identity_mismatch",
        category: "source",
        message: "The StockFactory UID mapping did not match the official token address.",
        retryable: false,
      },
    ]);
    expect(tokenCatalogErrorDefinitions.some((definition) =>
      officialAssetErrorDefinitions.some((official) => String(official.code) === definition.code),
    )).toBe(false);
    expect(tokenCatalogApplicationContracts.addSelection.failureCodes).toEqual(
      expect.arrayContaining([
        "factory_identity_mismatch",
        "token_code_missing",
        "token_identity_mismatch",
      ]),
    );
  });

  it("preserves bound-account failures without requiring a new default account choice", () => {
    for (const contract of [tokenCatalogApplicationContracts.addSelection, tokenCatalogApplicationContracts.removeSelection]) {
      for (const code of ["wallet_session_unusable", "wallet_account_unavailable", "runtime_state_unavailable", "request_aborted"]) {
        const failure = new WalletOperationError(code).failure;
        expect(contract.parseFailure(failure)).toEqual(failure);
      }
      expect(contract.failureCodes).not.toContain("wallet_account_selection_required");
      expect(contract.failureCodes).not.toContain("wallet_not_connected");
    }
  });

  it("keeps inspection input and application input objects strict", () => {
    expect(tokenInspectionInputSchema.parse({ asset, block: { kind: "latest" } })).toEqual({
      asset,
      block: { kind: "latest" },
    });
    expect(() => tokenInspectionInputSchema.parse({
      asset,
      block: { kind: "latest" },
      profileId: "caller-owned",
    })).toThrow();
    expect(() => tokenCatalogApplicationContracts.selection.parseInput({
      account: addressTarget,
      asset,
      profileId: "caller-owned",
    })).toThrow();
  });

  it("binds public token data references to their definition-owned source slots", async () => {
    const inspection = await createInspectionSuccess();
    const input = { asset, block: { kind: "latest" as const } };
    expect(() => parseCapabilitySuccess(tokenInspectCapability, input, inspection)).not.toThrow();
    expect(inspection.evidence.sources.every((source) =>
      /^[A-Za-z0-9_-]{43}$/u.test(source.recordDigest))).toBe(true);

    const deploymentSource = inspection.evidence.sources.find(
      (source) => source.purpose === "contract_deployment",
    );
    expect(deploymentSource).toBeDefined();
    if (deploymentSource === undefined) return;
    expect(() => parseCapabilitySuccess(tokenInspectCapability, input, {
      ...inspection,
      data: {
        ...inspection.data,
        totalSupply: {
          ...inspection.data.totalSupply,
          quantityObservationId: deploymentSource.observationId,
        },
      },
    })).toThrow();
    expect(inspection.data.metadata.symbol.status).toBe("available");
    if (inspection.data.metadata.symbol.status !== "available") return;
    expect(() => parseCapabilitySuccess(tokenInspectCapability, input, {
      ...inspection,
      data: {
        ...inspection.data,
        metadata: {
          ...inspection.data.metadata,
          symbol: {
            ...inspection.data.metadata.symbol,
            value: "ALT",
          },
        },
      },
    })).toThrow("record");
    for (const source of inspection.evidence.sources) {
      expect(() => parseCapabilitySuccess(tokenInspectCapability, input, {
        ...inspection,
        evidence: {
          ...inspection.evidence,
          sources: inspection.evidence.sources.map((candidate) => candidate === source
            ? { ...candidate, recordDigest: "A".repeat(43) as typeof candidate.recordDigest }
            : candidate),
        },
      })).toThrow();
    }
  });

  it("derives complete standard evidence from fixed members without synthetic sources", async () => {
    const inspection = await createInspectionSuccess();
    expect(inspection.evidence.conclusions.find(
      ({ id }) => id === "erc20_read_surface_observed",
    )).toMatchObject({
      status: "established",
      reason: "observed",
    });
    expect(inspection.evidence.conclusions.find(
      ({ id }) => id === "erc165_status_observed",
    )).toMatchObject({
      status: "established",
      reason: "observed",
    });
    for (const conclusionId of [
      "erc8056_status_observed",
      "erc8056_pending_multiplier_status_observed",
      "erc8056_conversion_status_observed",
      "erc8056_balances_status_observed",
      "erc8056_required_values_observed",
    ]) {
      expect(inspection.evidence.conclusions.find(({ id }) => id === conclusionId)).toMatchObject({
        status: "not_applicable",
        reason: "unsupported",
      });
    }
    expect(inspection.evidence.sources.filter((source) =>
      source.purpose.endsWith("_status") || source.purpose === "erc8056_required_values",
    ).map((source) => source.purpose)).toEqual(["erc165_status"]);
  });

  it("keeps unavailable standards explicit and rejects changed standard claims", async () => {
    const base = await createInspectionSuccess();
    const unavailableStandards = tokenStandardObservationResultSchema.parse({
      asset,
      block: base.data.analysis.block,
      standards: [
        { standardId: "erc20_read_surface", status: "observed" },
        { standardId: "erc165", status: "inconsistent" },
        { standardId: "erc8056", status: "unknown" },
        { standardId: "erc8056_pending_multiplier", status: "unknown" },
        { standardId: "erc8056_conversion", status: "unknown" },
        { standardId: "erc8056_balances", status: "unknown" },
      ],
    });
    const unavailable = await createInspectionSuccess(undefined, {
      standards: unavailableStandards,
    });
    expect(unavailable.evidence.conclusions.find(
      ({ id }) => id === "erc165_status_observed",
    )).toMatchObject({
      status: "unavailable",
      reason: "source_inconsistent",
    });
    expect(unavailable.evidence.conclusions.find(
      ({ id }) => id === "erc8056_status_observed",
    )).toMatchObject({
      status: "unavailable",
      reason: "not_observed",
    });
    expect(unavailable.evidence.sources.some((source) =>
      source.purpose === "erc8056_status")).toBe(false);

    const supportedStandards = tokenStandardObservationResultSchema.parse({
      asset,
      block: base.data.analysis.block,
      standards: [
        { standardId: "erc20_read_surface", status: "observed" },
        { standardId: "erc165", status: "supported" },
        { standardId: "erc8056", status: "supported" },
        { standardId: "erc8056_pending_multiplier", status: "supported" },
        { standardId: "erc8056_conversion", status: "not_supported" },
        { standardId: "erc8056_balances", status: "not_supported" },
      ],
      requiredErc8056: {
        currentMultiplier: "2",
        pendingMultiplier: "3",
        pendingEffectiveAt: "4",
      },
    });
    const supported = await createInspectionSuccess(undefined, { standards: supportedStandards });
    expect(supported.evidence.conclusions.filter((entry) =>
      entry.id.startsWith("erc") && entry.status === "established")).toHaveLength(7);

    const changedStatus = structuredClone(supported);
    changedStatus.data.standards.standards[4] = {
      standardId: "erc8056_conversion",
      status: "supported",
    };
    expect(() => parseCapabilitySuccess(
      tokenInspectCapability,
      { asset, block: { kind: "latest" } },
      changedStatus,
    )).toThrow();

    const changedValue = structuredClone(supported);
    if (changedValue.data.standards.requiredErc8056 === undefined) {
      throw new TypeError("Expected required ERC-8056 values.");
    }
    changedValue.data.standards.requiredErc8056.currentMultiplier =
      "5" as typeof changedValue.data.standards.requiredErc8056.currentMultiplier;
    expect(() => parseCapabilitySuccess(
      tokenInspectCapability,
      { asset, block: { kind: "latest" } },
      changedValue,
    )).toThrow();
  });

  it("admits only the closed decimals read-failure and numeric-state relation", async () => {
    const inspection = await createInspectionSuccess();
    expect(() => tokenInspectionDataSchema.parse({
      ...inspection.data,
      metadata: { ...inspection.data.metadata, decimalsReadFailure: "call_failed" },
    })).toThrow();
    expect(() => tokenInspectionDataSchema.parse({
      ...inspection.data,
      totalSupply: {
        ...inspection.data.totalSupply,
        decimals: {
          status: "unavailable",
          reason: "missing",
          observationIds: [inspection.data.totalSupply.decimals.status === "available"
            ? inspection.data.totalSupply.decimals.observationId
            : inspection.data.totalSupply.quantityObservationId],
        },
      },
    })).toThrow();
  });

  it("rejects every token-analysis claim change while retaining the original evidence", async () => {
    const input = { asset, block: { kind: "latest" as const } };
    const analysisBlock = chainAnchorSchema.parse({
      chainId: asset.chainId,
      blockNumber: "42",
      blockHash: `0x${"ab".repeat(32)}`,
      blockTimestamp: "2026-07-18T00:00:00.000Z",
    });
    const originalAnalysis = createExactResolvedAnalysis(asset.address, analysisBlock);
    const original = await createInspectionSuccess(input, { analysis: originalAnalysis });
    const exactAbsentAnalysis = contractAnalysisSchema.parse({
      chainId: asset.chainId,
      target: asset.address,
      block: analysisBlock,
      targetRuntimeCode: originalAnalysis.targetRuntimeCode,
      proxy: { status: "no_supported_proxy_observed" },
      sources: [{ role: "target", address: asset.address, status: "exact_match" }],
      declaredFunctions: { status: "observed", signatures: [] },
      controls: {
        owner: { status: "not_declared" },
        paused: { status: "not_declared" },
        defaultAdmins: { status: "not_declared" },
      },
    });
    const exactAbsent = await createInspectionSuccess(input, { analysis: exactAbsentAnalysis });
    const unavailableSource = await createInspectionSuccess(input);
    for (const [inspection, expected] of [
      [original, { status: "established", reason: "observed" }],
      [exactAbsent, { status: "not_applicable", reason: "not_present" }],
      [unavailableSource, { status: "unavailable", reason: "not_observed" }],
    ] as const) {
      expect(inspection.evidence.conclusions.find(
        ({ id }) => id === "contract_controls_observed",
      )).toMatchObject(expected);
    }
    const target = {
      chainId: asset.chainId,
      address: asset.address,
      block: analysisBlock,
      runtimeCode: originalAnalysis.targetRuntimeCode,
    };
    for (const mutation of validContractAnalysisClaimMutations(originalAnalysis)) {
      expect(() => assertContractAnalysisForTarget(target, mutation.analysis), mutation.label)
        .not.toThrow();
      expect(() => parseCapabilitySuccess(tokenInspectCapability, input, {
        ...original,
        data: { ...original.data, analysis: mutation.analysis },
      }), mutation.label).toThrow();
    }

    const changedOwner = validContractAnalysisClaimMutations(originalAnalysis).find(
      (mutation) => mutation.label === "owner",
    )?.analysis;
    expect(changedOwner).toBeDefined();
    if (changedOwner === undefined) return;
    const changedInspection = {
      ...original,
      data: { ...original.data, analysis: changedOwner },
    };
    const review = additionReviewFor(original);
    expect(() => parseTokenSelectionReview({
      ...review,
      decision: {
        ...review.decision,
        name: review.decision.name.status === "available"
          ? { ...review.decision.name, value: `${review.decision.name.value} changed` }
          : changedInspection.data.metadata.name,
      },
    }), "Review digest").toThrow();

    expect(() => parseCapabilitySuccess(tokenInspectCapability, input, {
      ...original,
      data: {
        ...original.data,
        analysis: reversedDeclaredFunctions(originalAnalysis),
      },
    }), "declared-function order").toThrow();

    const unavailableAnalysis = createExactResolvedAnalysis(asset.address, analysisBlock, {
      status: "unavailable",
      reason: "call_reverted",
    });
    const unavailable = await createInspectionSuccess(input, {
      analysis: unavailableAnalysis,
    });
    const changedReason = changeUnavailableOwnerReason(unavailableAnalysis);
    expect(() => assertContractAnalysisForTarget(target, changedReason)).not.toThrow();
    expect(() => parseCapabilitySuccess(tokenInspectCapability, input, {
      ...unavailable,
      data: { ...unavailable.data, analysis: changedReason },
    }), "unavailable reason").toThrow();
  });

  it("rejects every independent field mismatch in both token anchor relations", async () => {
    const inspection = await createInspectionSuccess();
    const anchorMutations = [
      { field: "chainId", value: "eip155:1" },
      { field: "blockNumber", value: "43" },
      { field: "blockHash", value: `0x${"cd".repeat(32)}` },
      { field: "blockTimestamp", value: "2026-07-18T00:00:01.000Z" },
    ] as const;

    for (const mutation of anchorMutations) {
      const invalidInspection = JSON.parse(JSON.stringify(inspection)) as {
        data: { standards: { block: Record<string, unknown> } };
      };
      invalidInspection.data.standards.block[mutation.field] = mutation.value;
      expect(() => tokenInspectionSuccessSchema.parse(invalidInspection)).toThrow();
    }

    const officialEvidence: NonNullable<
      AdditionReview["fixedEvidence"]["officialEvidence"]
    > = {
      status: "active",
      assetUid: parseHash32(`0x${"56".repeat(32)}`),
      snapshotRevision,
      verificationBlock: inspection.data.analysis.block,
    };
    const review = additionReviewFor(inspection, officialEvidence);
    expect(() => parseTokenSelectionReview(review)).not.toThrow();

    for (const mutation of anchorMutations) {
      const fixedEvidence = {
        ...review.fixedEvidence,
        officialEvidence: {
          ...officialEvidence,
          verificationBlock: {
            ...officialEvidence.verificationBlock,
            [mutation.field]: mutation.value,
          },
        },
      };
      const { reviewDigest: _digest, ...base } = review;
      const mutated = { ...base, fixedEvidence };
      expect(() => parseTokenSelectionReview({
        ...mutated,
        reviewDigest: tokenSelectionReviewDigest(mutated),
      })).toThrow();
    }
  });

  it("normalizes only the declared list defaults and keeps selection input exact", () => {
    expect(tokenCatalogApplicationContracts.selections.parseInput({ account: addressTarget })).toEqual({
      account: addressTarget,
      limit: 25,
      cursor: null,
    });
    expect(tokenCatalogApplicationContracts.selections.parseInput({
      account: addressTarget,
      limit: 25,
    })).toEqual({
      account: addressTarget,
      limit: 25,
      cursor: null,
    });
    expect(() => tokenCatalogApplicationContracts.selections.parseInput({ account: addressTarget, limit: 26 }))
      .toThrow();
    expect(tokenCatalogApplicationContracts.selectionChangeReview.parseInput({
      kind: "add",
      account: activeTarget,
      asset,
    })).toEqual({ kind: "add", account: activeTarget, asset });
    expect(() => tokenCatalogApplicationContracts.selectionChangeReview.parseInput({
      kind: "add",
      account: activeTarget,
      asset,
      settings: {},
    })).toThrow();
  });

  it("uses exact selection revision and operation identifier sizes", () => {
    expect(tokenCatalogContractLimits).toEqual({
      selectionRevisionBytes: 16,
      listDefaultLimit: 25,
      listMaximumLimit: 25,
      directActionUtf8Bytes: 32_768,
      reviewActionMilliseconds: 300_000,
    });
    for (const schema of [tokenSelectionRevisionSchema, tokenSelectionSetRevisionSchema]) {
      expect(schema.safeParse(Buffer.alloc(15).toString("base64url")).success).toBe(false);
      expect(schema.safeParse(Buffer.alloc(16).toString("base64url")).success).toBe(true);
      expect(schema.safeParse(Buffer.alloc(17).toString("base64url")).success).toBe(false);
    }
    expect(tokenCatalogOperationIdSchema.safeParse("A".repeat(43)).success).toBe(true);
    expect(tokenCatalogOperationIdSchema.safeParse("A".repeat(44)).success).toBe(false);
  });

  it("keeps the actual maximum selection page within the compatible-process response limit", () => {
    const selections = selectionPageEntries(25);
    const pageTarget = { kind: "address" as const, address: selections[0]!.account.address };
    const page = tokenCatalogApplicationContracts.selections.parsePublicSuccess(
      { chainId: selections[0]!.account.chainId, account: pageTarget, limit: 25, cursor: null },
      { account: selections[0]!.account, selections, nextCursor: null },
    );
    expect(Buffer.byteLength(`${canonicalJsonStringify(captureCanonicalJson(page))}\n`, "utf8"))
      .toBeLessThanOrEqual(internalResponseLimitBytes);
  });

  it("admits 25 selection results and rejects 26 independently of request correlation", () => {
    const schema = tokenCatalogApplicationContracts.selections.successSchema;
    expect(schema.safeParse({
      account: selectionPageEntries(25)[0]!.account,
      selections: selectionPageEntries(25),
      nextCursor: null,
    }).success)
      .toBe(true);
    expect(schema.safeParse({
      account: selectionPageEntries(26)[0]!.account,
      selections: selectionPageEntries(26),
      nextCursor: null,
    }).success)
      .toBe(false);
  });

  it("bounds the complete canonical direct action independently of permission counter admission", async () => {
    const inspection = await createInspectionSuccess(); const baseReview = additionReviewFor(inspection);
    const {reviewDigest: _digest, ...fields} = baseReview;
    const actionAtBlockDigits = (digits: number) => {
      const candidate = {...fields, fixedEvidence: {...fields.fixedEvidence, inspectionBlock: {...fields.fixedEvidence.inspectionBlock, blockNumber: "1".repeat(digits)}}};
      const review = parseTokenSelectionReview({...candidate, reviewDigest: tokenSelectionReviewDigest(candidate)});
      const action = {review, initiatedBy: "mcp_app" as const};
      return {action, bytes: Buffer.byteLength(canonicalJsonStringify(captureCanonicalJson(action)))};
    };
    const baseline = actionAtBlockDigits(1); const exact = actionAtBlockDigits(1 + 32_768 - baseline.bytes); const over = actionAtBlockDigits(2 + 32_768 - baseline.bytes);
    expect(exact.bytes).toBe(32_768); expect(over.bytes).toBe(32_769);
    expect(tokenSelectionDirectActionSchema.parse(exact.action)).toEqual(exact.action);
    expect(() => tokenSelectionDirectActionSchema.parse(over.action)).toThrow("too large");
    const overflow = {...fields, precondition: {...fields.precondition, accountTarget: {kind: "active_wallet" as const,
      permission: {connectionId: "wallet-session:" + "A".repeat(43), account: baseReview.target.account, requiredMethods: [], permissionRevision: "9223372036854775808"}}}};
    expect(() => tokenSelectionReviewDigest(overflow)).toThrow();
  });

  it("owns the exact 300,000 millisecond Review action lifetime", async () => {
    const inspection = await createInspectionSuccess();
    const baseReview = additionReviewFor(inspection);
    const reviewAtOffset = (offsetMilliseconds: number) => {
      const { reviewDigest: _digest, ...withoutDigest } = baseReview;
      const candidate = {
        ...withoutDigest,
        actionExpiresAt: new Date(
          Date.parse(withoutDigest.createdAt) + 300_000 + offsetMilliseconds,
        ).toISOString(),
      };
      return {
        ...candidate,
        reviewDigest: tokenSelectionReviewDigest(candidate),
      };
    };
    expect(() => parseTokenSelectionReview(reviewAtOffset(0))).not.toThrow();
    expect(() => parseTokenSelectionReview(reviewAtOffset(-1))).toThrow("inconsistent");
    expect(() => parseTokenSelectionReview(reviewAtOffset(1))).toThrow("inconsistent");
  });

  it("consumes the Official Asset revision contract in both Review fields", async () => {
    const inspection = await createInspectionSuccess();
    const exactRevision = Buffer.alloc(16, 3).toString("base64url");
    const officialEvidence = {
      status: "active",
      assetUid: parseHash32(`0x${"56".repeat(32)}`),
      snapshotRevision: exactRevision,
      verificationBlock: inspection.data.analysis.block,
    };
    expect(() => tokenOfficialSelectionEvidenceSchema.parse(officialEvidence)).not.toThrow();
    const review = additionReviewFor(
      inspection,
      tokenOfficialSelectionEvidenceSchema.parse(officialEvidence),
    );
    const { reviewDigest: _digest, ...withoutDigest } = review;
    for (const byteLength of [15, 17]) {
      const revision = Buffer.alloc(byteLength, 3).toString("base64url");
      expect(() => tokenOfficialSelectionEvidenceSchema.parse({
        ...officialEvidence,
        snapshotRevision: revision,
      })).toThrow();
      expect(() => tokenSelectionReviewDigest({
        ...withoutDigest,
        fixedEvidence: {
          ...withoutDigest.fixedEvidence,
          officialSnapshotRevision: revision,
        },
      })).toThrow();
    }
  });

  it("rejects accessor, proxy, and additional-field inputs before authority use", () => {
    const accessor = Object.defineProperty({ account: addressTarget }, "asset", {
      enumerable: true,
      get: () => asset,
    });
    expect(() => tokenCatalogApplicationContracts.selection.parseInput(accessor)).toThrow();

    const proxied = new Proxy({ account: addressTarget, asset }, {
      ownKeys: () => { throw new Error("trap"); },
    });
    expect(() => tokenCatalogApplicationContracts.selection.parseInput(proxied)).toThrow();
    expect(() => tokenCatalogApplicationContracts.selection.parseInput({
      account: addressTarget,
      asset,
      extra: true,
    })).toThrow();
  });

  it("binds list and Review successes to the exact normalized request", async () => {
    const inspection = await createInspectionSuccess();
    const secondAsset = erc20AssetIdentitySchema.parse({ ...asset, address: `0x${"13".repeat(20)}` });
    const secondInspection = await createInspectionSuccess({ asset: secondAsset, block: { kind: "latest" } });
    const page = {
      account,
      selections: [
        selectionFor(inspection),
        selectionFor(secondInspection),
      ],
      nextCursor: secondAsset.address,
    };
    expect(tokenCatalogApplicationContracts.selections.parsePublicSuccess(
      tokenCatalogApplicationContracts.selections.parseInput({ account: addressTarget, limit: 2 }),
      page,
    )).toEqual(page);
    expect(() => tokenCatalogApplicationContracts.selections.parsePublicSuccess(
      tokenCatalogApplicationContracts.selections.parseInput({ account: addressTarget, limit: 1 }),
      { ...page, nextCursor: null },
    )).toThrow("Token selection page does not match its request.");
    expect(() => tokenCatalogApplicationContracts.selections.parsePublicSuccess(
      tokenCatalogApplicationContracts.selections.parseInput({
        account: addressTarget,
        limit: 2,
        cursor: asset.address,
      }),
      page,
    )).toThrow();
    expect(() => tokenCatalogApplicationContracts.selections.parsePublicSuccess(
      tokenCatalogApplicationContracts.selections.parseInput({ account: addressTarget, limit: 3 }),
      page,
    )).toThrow();

    const review = additionReviewFor(inspection);
    const reviewResult = { review };
    expect(tokenCatalogApplicationContracts.selectionChangeReview.parsePublicSuccess(
      { kind: "add", account: activeTarget, asset },
      reviewResult,
    )).toEqual(reviewResult);
    expect(() => tokenCatalogApplicationContracts.selectionChangeReview.parsePublicSuccess(
      { kind: "add", account: activeTarget, asset: secondAsset },
      reviewResult,
    )).toThrow();
  });

  it("binds empty and nonempty selection reads to one explicit account", async () => {
    const inspection = await createInspectionSuccess();
    const detail = { selection: selectionFor(inspection), historicalInspection: null };
    expect(tokenCatalogApplicationContracts.selection.parsePublicSuccess(
      { account: addressTarget, asset },
      detail,
    )).toEqual(detail);
    const foreignTarget = {
      kind: "address" as const,
      address: `0x${"ff".repeat(20)}`,
    };
    expect(() => tokenCatalogApplicationContracts.selection.parsePublicSuccess(
      { account: foreignTarget, asset },
      detail,
    )).toThrow();

    expect(tokenCatalogApplicationContracts.selections.parsePublicSuccess(
      { account: addressTarget, limit: 25, cursor: null },
      { account, selections: [], nextCursor: null },
    )).toEqual({ account, selections: [], nextCursor: null });
    expect(() => tokenCatalogApplicationContracts.selections.parsePublicSuccess(
      { account: foreignTarget, limit: 25, cursor: null },
      { account, selections: [], nextCursor: null },
    )).toThrow();
  });


  it("binds selection chain and lifetime independently of enclosing result relations", async () => {
    const selection = tokenSelectionSchema.parse(selectionFor(await createInspectionSuccess()));
    const contract = tokenCatalogApplicationContracts.selections;
    const request = contract.parseInput({ account: addressTarget });
    const page = { account, selections: [selection], nextCursor: null };
    expect(contract.parsePublicSuccess(request, page)).toEqual(page);
    const laterSelection = { ...selection, updatedAt: parseUtcTimestamp("2026-07-18T00:00:04.000Z") };
    expect(tokenSelectionSchema.parse(laterSelection)).toEqual(laterSelection);

    for (const [relation, invalid] of [
      ["account and asset chain", {
        ...selection, asset: erc20AssetIdentitySchema.parse({ ...selection.asset, chainId: "eip155:1" }),
      }],
      ["creation and update time", {
        ...selection, updatedAt: parseUtcTimestamp("2026-07-18T00:00:02.000Z"),
      }],
    ] as const) {
      expect(() => tokenSelectionSchema.parse(invalid), relation)
        .toThrow("Token selection identity is invalid.");
      expect(() => contract.parsePublicSuccess(request, { ...page, selections: [invalid] }), relation)
        .toThrow("Token selection identity is invalid.");
    }
  });

  it("binds selection-page accounts before request correlation", async () => {
    const selection = tokenSelectionSchema.parse(selectionFor(await createInspectionSuccess()));
    const schema = tokenCatalogApplicationContracts.selections.successSchema;
    const page = { account, selections: [selection], nextCursor: null };
    expect(schema.parse(page)).toEqual(page);
    for (const changedAccount of [
      { ...account, address: `0x${"ff".repeat(20)}` },
      { ...account, chainId: "eip155:1" },
    ]) {
      expect(() => schema.parse({ ...page, account: changedAccount }))
        .toThrow("Token selection page mixes accounts.");
    }
  });

  it("binds Review accounts and selectors without checksum or adjacent-kind masking", async () => {
    const inspection = await createInspectionSuccess();
    const { reviewDigest: _digest, ...base } = additionReviewFor(inspection);
    const explicit = {
      ...base, precondition: { ...base.precondition, accountTarget: { kind: "address" as const } },
    };
    const review = parseTokenSelectionReview({
      ...explicit, reviewDigest: tokenSelectionReviewDigest(explicit),
    });
    const contract = tokenCatalogApplicationContracts.selectionChangeReview;
    expect(contract.parsePublicSuccess({ kind: "add", account: addressTarget, asset }, { review }))
      .toEqual({ review });
    expect(() => contract.parsePublicSuccess({
      kind: "add", account: { kind: "address", address: `0x${"ff".repeat(20)}` }, asset,
    }, { review })).toThrow("Token selection Review does not match its request.");
    expect(() => contract.parsePublicSuccess({ kind: "add", account: activeTarget, asset }, { review }))
      .toThrow("Token selection Review does not match its request.");

    const wrongChain = { ...explicit, target: {
      ...explicit.target, account: { ...account, chainId: "eip155:1" },
    } };
    expect(() => parseTokenSelectionReview({
      ...wrongChain, reviewDigest: tokenSelectionReviewDigest(wrongChain),
    })).toThrow("Token selection Review is inconsistent.");

    const previous = tokenSelectionSchema.parse({ ...selectionFor(inspection), included: false });
    const readdition = {
      ...explicit, precondition: {
        ...explicit.precondition, previousSelection: previous,
        selectionSetRevision: Buffer.alloc(16, 4).toString("base64url"),
      },
    };
    expect(() => parseTokenSelectionReview({
      ...readdition, reviewDigest: tokenSelectionReviewDigest(readdition),
    })).not.toThrow();
    const wrongPrevious = {
      ...readdition, precondition: {
        ...readdition.precondition,
        previousSelection: tokenSelectionSchema.parse({
          ...previous, account: { ...account, address: `0x${"ff".repeat(20)}` },
        }),
      },
    };
    expect(() => parseTokenSelectionReview({
      ...wrongPrevious, reviewDigest: tokenSelectionReviewDigest(wrongPrevious),
    })).toThrow("Token selection Review is inconsistent.");
  });

  it("binds a terminal selection to its Review account independently of action correlation", async () => {
    const completed = await createTokenOperation({ kind: "add" });
    expect(tokenCatalogOperationSchema.parse(completed)).toEqual(completed);
    const foreign = tokenSelectionSchema.parse({
      ...completed.result.selection.selection,
      account: { ...account, address: `0x${"ff".repeat(20)}` },
    });
    expect(() => tokenCatalogOperationSchema.parse({
      ...completed, result: {
        ...completed.result, selection: { ...completed.result.selection, selection: foreign },
      },
    })).toThrow("Token selection operation is inconsistent.");
  });

  it("owns strict direct actions and correlates them with one immutable terminal result", async () => {
    const completed = await createTokenOperation({ kind: "add", initiatedBy: "mcp_app" });
    const action = { review: completed.review, initiatedBy: "mcp_app" as const };
    expect(tokenCatalogApplicationContracts.addSelection.parseInput(action)).toEqual(action);
    expect(Object.isFrozen(tokenCatalogApplicationContracts.addSelection.parseInput(action))).toBe(true);
    expect(() => tokenCatalogApplicationContracts.addSelection.parseInput({ ...action, extra: true }))
      .toThrow();
    expect(tokenCatalogApplicationContracts.addSelection.parsePublicSuccess(action, completed))
      .toEqual(completed);
    if (completed.review.kind !== "add") throw new TypeError("Addition Review fixture is invalid.");
    const { reviewDigest: _digest, ...reviewBase } = completed.review;
    const changedInspection = await createInspectionSuccess(undefined, { name: "Changed approved label" });
    const changedReview = {
      ...reviewBase,
      ...createTokenAdditionReviewProjection({
        inspection: changedInspection,
        officialSnapshotRevision: reviewBase.fixedEvidence.officialSnapshotRevision,
        officialMember: null,
        officialVerification: null,
      }),
    };
    const sameIdDifferentReview = tokenCatalogOperationSchema.parse({
      ...completed, review: {
        ...changedReview, reviewDigest: tokenSelectionReviewDigest(changedReview),
      },
      result: { ...completed.result, selection: {
        ...completed.result.selection, historicalInspection: changedInspection,
      } },
    });
    expect(() => tokenCatalogApplicationContracts.addSelection.parsePublicSuccess(action, sameIdDifferentReview))
      .toThrow("Token selection operation does not match its action.");
    expect(() => tokenCatalogApplicationContracts.addSelection.parsePublicSuccess(action, {
      ...completed,
      operationId: Buffer.alloc(32, 7).toString("base64url"),
    })).toThrow();

    const other = await createTokenOperation({
      kind: "add",
      operationId: Buffer.alloc(32, 8).toString("base64url"),
      initiatedBy: "mcp_app",
    });
    expect(() => tokenCatalogApplicationContracts.addSelection.parsePublicSuccess(action, other))
      .toThrow();
    expect(() => tokenCatalogApplicationContracts.removeSelection.parseInput(action as never))
      .toThrow();
  });

  it("projects exact structural schemas for Review, action, and terminal operation", async () => {
    const completed = await createTokenOperation({ kind: "add", initiatedBy: "cli" });
    const reviewResult = { review: completed.review };
    const action = { review: completed.review, initiatedBy: "cli" as const };
    const schemaFor = (capabilityId: string): object => {
      const projection = tokenCatalogContractProjection.applications.find(
        (candidate) => candidate.capabilityId === capabilityId,
      );
      if (projection === undefined) throw new Error(`Missing contract projection: ${capabilityId}`);
      return projection.successSchema as object;
    };
    const ajv = new Ajv2020({
      strict: true,
      formats: { uri: true, "date-time": true },
    });
    const validateReview = ajv.compile(schemaFor("token.selection_change_review"));
    const validateAction = ajv.compile(schemaFor("token.add_selection"));
    const validateOperation = ajv.compile(schemaFor("token.operation"));

    expect(validateReview(reviewResult)).toBe(true);
    expect(validateReview({ ...reviewResult, extra: true })).toBe(false);
    expect(validateAction(completed)).toBe(true);
    expect(validateAction({ ...completed, state: "applying" })).toBe(false);
    expect(validateOperation(completed)).toBe(true);
    expect(tokenCatalogApplicationContracts.addSelection.inputSchema.parse(action)).toEqual(action);
  });

  it("narrows every operation to one completed result and exact kind", () => {
    const audit = (operation: TokenCatalogOperation): void => {
      expect(operation.state).toBe("completed");
      if (operation.kind === "remove") {
        expectTypeOf(operation.result).toEqualTypeOf<
          TokenCatalogOperationVariant<"remove">["result"]
        >();
      }
      if (operation.kind === "add") {
        expectTypeOf(operation.result).toEqualTypeOf<
          TokenCatalogOperationVariant<"add">["result"]
        >();
      }
    };
    expect(audit).toBeTypeOf("function");
  });

  it("makes historical inspection part of addition only", async () => {
    const addition = await createTokenOperation({ kind: "add" });
    const removal = await createTokenOperation({ kind: "remove" });
    expect(addition.result.selection.historicalInspection).not.toBeNull();
    if (removal.kind !== "remove") throw new TypeError("Removal fixture kind changed.");
    const absentInspection: null = removal.result.selection.historicalInspection;
    expect(absentInspection).toBeNull();

    expect(() => tokenCatalogOperationSchema.parse({
      ...addition,
      result: {
        ...addition.result,
        selection: { ...addition.result.selection, historicalInspection: null },
      },
    })).toThrow();
    expect(() => tokenCatalogOperationSchema.parse({
      ...removal,
      result: {
        ...removal.result,
        selection: {
          ...removal.result.selection,
          historicalInspection: addition.result.selection.historicalInspection,
        },
      },
    })).toThrow();

    const operationSchema = tokenCatalogApplicationContracts.operation.successSchema;
    const projected = new Ajv2020({ strict: true, formats: { uri: true, "date-time": true } })
      .compile(JSON.parse(canonicalOutputSchema(operationSchema)));
    expect(projected(addition)).toBe(true);
    expect(projected(removal)).toBe(true);
    expect(projected({
      ...removal,
      result: {
        ...removal.result,
        selection: {
          ...removal.result.selection,
          historicalInspection: addition.result.selection.historicalInspection,
        },
      },
    })).toBe(false);
  });

  it("binds completed selection results to the reviewed inspection and lifecycle", async () => {
    const add = await createTokenOperation({ kind: "add" });
    expect(tokenCatalogOperationSchema.parse(add)).toEqual(add);
    expect(() => tokenCatalogOperationSchema.parse({
      ...add,
      result: {
        ...add.result,
        selection: {
          ...add.result.selection,
          selection: {
            ...add.result.selection.selection,
            updatedAt: "2026-07-18T00:00:05.000Z",
          },
        },
      },
    })).toThrow("Token selection operation is inconsistent.");
  });

  it("owns exact-request and historical-inspection asset relations independently", async () => {
    const inspection = await createInspectionSuccess();
    const selection = tokenSelectionSchema.parse(selectionFor(inspection));
    const foreignChain = "eip155:1";
    const otherChainSelection = tokenSelectionSchema.parse({
      ...selection, account: { ...selection.account, chainId: foreignChain },
      asset: { ...selection.asset, chainId: foreignChain },
    });
    const otherChainDetail = tokenSelectionDetailSchema.parse({
      selection: otherChainSelection, historicalInspection: null,
    });
    expect(() => tokenCatalogApplicationContracts.selection.parsePublicSuccess(
      { account: addressTarget, asset }, otherChainDetail,
    )).toThrow("Token selection target mismatch.");
    expect(tokenSelectionDetailSchema.parse({ selection, historicalInspection: inspection }).selection)
      .toEqual(selection);
    for (const foreignSelection of [otherChainSelection, tokenSelectionSchema.parse({
      ...selection, asset: { ...selection.asset, address: `0x${"13".repeat(20)}` },
    })]) {
      expect(() => tokenSelectionDetailSchema.parse({
        selection: foreignSelection, historicalInspection: inspection,
      })).toThrow("Historical selection inspection identity is invalid.");
    }
  });

  it("owns Token list order, uniqueness and last-address continuation", () => {
    const selections = selectionPageEntries(3);
    const schema = tokenCatalogApplicationContracts.selections.successSchema;
    const page = { account: selections[0]!.account, selections, nextCursor: selections[2]!.asset.address };
    expect(schema.parse(page)).toEqual(page);
    for (const invalid of [[...selections].reverse(), [selections[0]!, selections[0]!]]) {
      expect(() => schema.parse({ ...page, selections: invalid, nextCursor: null }))
        .toThrow("Token selections are not canonically ordered.");
    }
    expect(() => schema.parse({ ...page, nextCursor: selections[0]!.asset.address }))
      .toThrow("Token selection cursor is invalid.");
    expect(() => schema.parse({ ...page, selections: [] }))
      .toThrow("Token selection cursor is invalid.");
  });

  it("binds Review kind, asset chain, removal revision and queried operation ID", async () => {
    const completed = await createTokenOperation({ kind: "remove" });
    const contract = tokenCatalogApplicationContracts.selectionChangeReview;
    const request = {
      kind: "remove" as const, account: activeTarget, asset,
      expectedRevision: completed.review.precondition.previousSelection!.revision,
    };
    expect(contract.parsePublicSuccess(request, { review: completed.review }).review).toEqual(completed.review);
    for (const invalid of [
      { kind: "add", account: activeTarget, asset },
      { ...request, asset: { ...asset, chainId: "eip155:1" } },
      { ...request, expectedRevision: Buffer.alloc(16, 9).toString("base64url") },
    ]) expect(() => contract.parsePublicSuccess(invalid, { review: completed.review }))
      .toThrow("Token selection Review does not match its request.");
    expect(tokenCatalogApplicationContracts.operation.parsePublicSuccess(
      { operationId: completed.operationId }, completed,
    )).toEqual(completed);
    expect(() => tokenCatalogApplicationContracts.operation.parsePublicSuccess(
      { operationId: Buffer.alloc(32, 9).toString("base64url") }, completed,
    )).toThrow("Token selection operation identity mismatch.");
  });

  it("owns Review predecessor eligibility and fixed Official evidence", async () => {
    const inspection = await createInspectionSuccess();
    const base = additionReviewFor(inspection);
    const reviewContract = tokenCatalogApplicationContracts.selectionChangeReview;
    const request = { kind: "add" as const, account: activeTarget, asset };
    expect(reviewContract.parsePublicSuccess(request, { review: base })).toEqual({ review: base });
    const foreignBlock = chainAnchorSchema.parse({
      ...base.fixedEvidence.inspectionBlock, chainId: "eip155:1",
    });
    const foreignBlockReview = withReviewDigest({
      ...base, fixedEvidence: { ...base.fixedEvidence, inspectionBlock: foreignBlock },
    });
    expect(() => reviewContract.parsePublicSuccess(request, { review: foreignBlockReview }))
      .toThrow("Token addition Review is inconsistent.");

    const previous = tokenSelectionSchema.parse({ ...selectionFor(inspection), included: false });
    const readdition = parseTokenSelectionReview(withReviewDigest({
      ...base, precondition: { ...base.precondition, previousSelection: previous, selectionSetRevision: revisionA },
    }));
    for (const precondition of [
      { ...readdition.precondition, previousSelection: { ...previous, asset: { ...previous.asset, address: `0x${"13".repeat(20)}` } } },
      { ...readdition.precondition, previousSelection: { ...previous, included: true } },
      { ...readdition.precondition, selectionSetRevision: null },
    ]) expect(() => parseTokenSelectionReview(withReviewDigest({ ...readdition, precondition })))
      .toThrow("inconsistent");

    const evidence = tokenOfficialSelectionEvidenceSchema.parse({
      status: "active",
      assetUid: `0x${"45".repeat(32)}`, snapshotRevision,
      verificationBlock: inspection.data.analysis.block,
    });
    const official = parseTokenSelectionReview(withReviewDigest({
      ...base, decision: { ...base.decision, officialClassification: "official" },
      fixedEvidence: { ...base.fixedEvidence, officialEvidence: evidence },
    }));
    for (const invalid of [
      { ...base, decision: { ...base.decision, officialClassification: "official" } },
      { ...base, fixedEvidence: { ...base.fixedEvidence, officialEvidence: evidence } },
      { ...official, fixedEvidence: { ...base.fixedEvidence, officialEvidence: {
        ...evidence, snapshotRevision: Buffer.alloc(16, 8).toString("base64url"),
      } } },
    ]) expect(() => parseTokenSelectionReview(withReviewDigest(invalid)))
      .toThrow("Token addition Review is inconsistent.");

    const removal = (await createTokenOperation({ kind: "remove" })).review;
    for (const precondition of [
      { ...removal.precondition, previousSelection: null },
      { ...removal.precondition, previousSelection: { ...removal.precondition.previousSelection!, included: false } },
      { ...removal.precondition, selectionSetRevision: null },
    ]) expect(() => parseTokenSelectionReview(withReviewDigest({ ...removal, precondition })))
      .toThrow("Token removal Review is inconsistent.");
  });

  it("binds completed additions to the exact inspection-derived Review facts", async () => {
    const completed = await createTokenOperation({ kind: "add" });
    if (completed.review.kind !== "add") throw new TypeError("Expected addition Review.");
    const review = completed.review;
    const candidates = [
      { ...review, fixedEvidence: { ...review.fixedEvidence, inspectionBlock: {
        ...review.fixedEvidence.inspectionBlock, blockNumber: "43",
      } } },
      { ...review, decision: { ...review.decision, name: { status: "available", value: "Different name" } } },
      { ...review, decision: { ...review.decision, symbol: { status: "available", value: "DIFF" } } },
      { ...review, decision: { ...review.decision, warningCodes: [] } },
    ];
    expect(review.decision.warningCodes).toContain("partial_result");
    for (const candidate of candidates) {
      const validReview = parseTokenSelectionReview(withReviewDigest(candidate));
      expect(() => tokenCatalogOperationSchema.parse({ ...completed, review: validReview }))
        .toThrow("Token selection Review differs from its inspection.");
    }
  });

  it("owns completed inclusion, revision and creation-time transitions", async () => {
    const addition = await createTokenOperation({ kind: "add" });
    const removal = await createTokenOperation({ kind: "remove" });
    const addSelection = addition.result.selection.selection;
    const removedSelection = removal.result.selection.selection;
    const earlier = "2026-07-18T00:00:02.000Z";
    const changedSelection = (operation: TokenCatalogOperation, selection: object) => ({
      ...operation, result: { ...operation.result, selection: {
        ...operation.result.selection, selection: tokenSelectionSchema.parse(selection),
      } },
    });
    const cases = [
      { ...changedSelection(addition, { ...addSelection, createdAt: earlier, updatedAt: earlier }), completedAt: earlier },
      changedSelection(addition, { ...addSelection, createdAt: earlier }),
      changedSelection(removal, { ...removedSelection, createdAt: earlier }),
      changedSelection(addition, { ...addSelection, included: false }),
      changedSelection(removal, { ...removedSelection, revision: removal.review.precondition.previousSelection!.revision }),
      { ...removal, result: { ...removal.result, selectionSetRevision: removal.review.precondition.selectionSetRevision } },
      { ...addition, operationId: Buffer.alloc(32, 9).toString("base64url") },
      { ...addition, review: parseTokenSelectionReview(withReviewDigest({
        ...addition.review, target: { ...addition.review.target, asset: { ...asset, address: `0x${"13".repeat(20)}` } },
      })) },
    ];
    for (const invalid of cases) expect(() => tokenCatalogOperationSchema.parse(invalid))
      .toThrow("Token selection operation is inconsistent.");
  });
});
