/** Private bridge between admission decisions and intake Findings. */
import { claimIntake } from "./intake-state.js";
import { PersistenceError, type StoreTransaction } from "./contracts.js";

export interface AdmissionManifestPin {
  readonly manifestId: string;
  readonly manifestRevisionId: string;
}

export interface PrivateFindingGateFacts {
  /** True when the verified intake projection contains an incomplete coverage Finding. */
  readonly incompleteCoverage: boolean;
  /** Stable Finding ids for withheld security Findings; private decision linkage only. */
  readonly withheldSecurityFindingIds: readonly string[];
}

const INCOMPLETE = "Inspection was incomplete. Other observations may be missing.";
const PAGE = 10_000;

/**
 * Call in the same live writer transaction as decision append, after readParts
 * verified every exact pin. Scans public intake Findings for incomplete coverage
 * and consults sealed Finding facts for embargoed Findings. No payload reader,
 * release, or consume operation is exposed here.
 */
export async function inspectPrivateAdmissionFindings(
  tx: StoreTransaction,
  operationRef: string,
  manifestPins: readonly AdmissionManifestPin[],
): Promise<PrivateFindingGateFacts> {
  const pins = new Map(manifestPins.map(pin => [pin.manifestId, pin.manifestRevisionId]));
  let incompleteCoverage = false;
  let after = 0;
  for (;;) {
    const page = await tx.listRevisions(after, PAGE);
    if (page.length === 0) break;
    for (const row of page) {
      if (row.operationRef !== operationRef || row.recordType !== "finding") continue;
      const record = row.record;
      if (record.recordType !== "finding") throw new PersistenceError("integrity", "The intake projection is inconsistent");
      if (pins.get(record.manifest.manifestId) !== record.manifest.manifestRevisionId) {
        throw new PersistenceError("integrity", "The intake projection is inconsistent");
      }
      if (record.finding.limitations.includes(INCOMPLETE)) incompleteCoverage = true;
    }
    after = page.at(-1)!.sequence;
    if (page.length < PAGE) break;
  }
  const privateFacts = await claimIntake.lease.inspectPrivate(tx, { operationRef, manifestPins });
  return Object.freeze({
    incompleteCoverage: incompleteCoverage || privateFacts.incompleteCoverage,
    withheldSecurityFindingIds: privateFacts.withheldSecurityFindingIds,
  });
}
