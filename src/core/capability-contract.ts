import { z, type ZodType } from "zod";

import {
  createEvidenceSchemaSet,
  evidenceConclusionCountLimit,
  evidenceObservationCountLimit,
  evidenceWarningCountLimit,
  type Conclusion,
  type Coverage,
  type EvidenceSource,
  type Warning,
} from "./evidence.js";
import {type ChainId, type ContractVersion} from "./primitives.js";
import { jsonObject } from "./json-object.js";
import { createPrimitiveSchemaSet, type UtcTimestamp } from "./primitives.js";

const contractPrimitives = createPrimitiveSchemaSet();


export const maximumSuccessUtf8Bytes = 8_388_607 as const;

export const capabilityIdPatternSource =
  "[a-z][a-z0-9]*(?:_[a-z0-9]+)*\\.[a-z][a-z0-9]*(?:_[a-z0-9]+)*";

const capabilityIdAsciiLengthLimit = 64 as const;

export const createCapabilityIdSchema = () => z
  .string()
  .min(1)
  .max(capabilityIdAsciiLengthLimit)
  .regex(new RegExp("^" + capabilityIdPatternSource + "$"))
  .brand("CapabilityId");

export const capabilityIdSchema = createCapabilityIdSchema();
export type CapabilityId = z.infer<typeof capabilityIdSchema>;

export interface CapabilitySuccess<Data> {
  readonly ok: true;
  readonly meta: {
    readonly capabilityId: CapabilityId;
    readonly contractVersion: ContractVersion;
    readonly chainId: ChainId;
    readonly evaluatedAt: UtcTimestamp;
  };
  readonly data: Data;
  readonly evidence: {
    readonly sources: readonly EvidenceSource[];
    readonly conclusions: readonly Conclusion[];
    readonly coverage: Coverage;
  };
  readonly warnings: readonly Warning[];
}

export const createCapabilitySuccessSchema = <Data>(
  capabilityId: CapabilityId,
  contractVersion: ContractVersion,
  dataSchema: ZodType<Data>,
  nativeChainIdSchema: ZodType<string>,
  nativeEvidence: ReturnType<typeof createEvidenceSchemaSet>,
) => jsonObject({
  ok: z.literal(true),
  meta: jsonObject({
    capabilityId: z.literal(capabilityId),
    contractVersion: z.literal(contractVersion),
    chainId: nativeChainIdSchema,
    evaluatedAt: contractPrimitives.utcTimestamp,
  }).strict(),
  data: dataSchema,
  evidence: jsonObject({
    sources: z.array(nativeEvidence.evidenceSource).max(evidenceObservationCountLimit),
    conclusions: z.array(nativeEvidence.conclusion).max(evidenceConclusionCountLimit),
    coverage: nativeEvidence.coverage,
  }).strict(),
  warnings: z.array(nativeEvidence.warning).max(evidenceWarningCountLimit),
}).strict();

export const assertCapabilitySuccessChainScope = <Data>(
  success: CapabilitySuccess<Data>,
): void => {
  if (success.evidence.sources.some((source) =>
    source.chainAnchor !== undefined && source.chainAnchor.chainId !== success.meta.chainId)) {
    throw new TypeError("Evidence chain scope mismatch.");
  }
};
