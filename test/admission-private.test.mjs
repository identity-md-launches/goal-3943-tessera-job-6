import assert from "node:assert/strict";
import test from "node:test";
import { inspectPrivateAdmissionFindings } from "../dist/persistence/admission-private.js";
import { consumeDueIntakeFindings, sealIntakeFinding } from "../dist/persistence/intake-state.js";
import { createMemoryStore } from "../dist/persistence/memory-store.js";
import { canonicalize, sha256Hex } from "../dist/persistence/jcs.js";
import { openPostgresStore } from "../dist/persistence/postgres/index.js";
import { openPglite } from "./support/persistence/pglite.mjs";

const NOW = "2026-01-01T00:00:00.000Z";
const PIN = { manifestId: "urn:tessera:manifest:one", manifestRevisionId: "urn:tessera:revision:one" };
const OTHER = { manifestId: "urn:tessera:manifest:two", manifestRevisionId: "urn:tessera:revision:two" };
const op = "operation-private";
function finding(id, options = {}) {
  return {
    schemaVersion: "1", recordType: "finding", findingId: id, revisionId: `urn:tessera:revision:${id}`,
    manifest: PIN,
    finding: { schemaVersion: "1", recordType: "finding", findingId: id,
      target: { kind: "question", question: "private internal fixture" },
      scope: { subject: { kind: "record", recordId: PIN.manifestId }, coverage: "one exact entry" },
      evidence: ["urn:tessera:evidence:one"], method: { name: "Bounded static intake inspection" },
      assessor: { kind: "process", process: "test" },
      result: { kind: "assessment", conclusion: options.security ? 'Scanner reported {"kind":"security-secret","detail":"PRIVATE-CANARY"}' : "ordinary observation" },
      limitations: options.incomplete ? ["Inspection was incomplete. Other observations may be missing."] : [], assessedAt: NOW },
  };
}
function seal(tx, id, options = {}, operationRef = op) {
  return sealIntakeFinding(tx, { sealId: id, operationRef, payload: finding(id, options), sealedAt: NOW, releaseAt: NOW });
}
const check = (store, pins = [PIN]) => store.transact(tx => inspectPrivateAdmissionFindings(tx, op, pins));

async function cases(t, store) {
  t.after(() => store.close());
  assert.deepEqual(await check(store), { incompleteCoverage: false, withheldSecurityFindingIds: [] });
  await store.transact(async tx => {
    await seal(tx, "finding-security", { security: true });
    await seal(tx, "finding-incomplete", { incomplete: true });
  });
  assert.deepEqual(await check(store), { incompleteCoverage: true, withheldSecurityFindingIds: ["finding-security"] });
  await store.transact(tx => seal(tx, "finding-other-intake", { security: true }, "operation-other"));
  assert.deepEqual(await store.transact(tx => inspectPrivateAdmissionFindings(tx, "operation-other", [PIN])),
    { incompleteCoverage: false, withheldSecurityFindingIds: ["finding-other-intake"] });
  await assert.rejects(check(store, [OTHER]), { code: "integrity" });
  await assert.rejects(store.read(tx => inspectPrivateAdmissionFindings(tx, op, [PIN])), { code: "invalid-request" });

  // A failed operation rolls back both the seal and its durable gate fact.
  const marker = new Error("rollback");
  await assert.rejects(store.transact(async tx => { await seal(tx, "rolled-back", { security: true }); throw marker; }), e => e === marker);
  assert.deepEqual(await check(store), { incompleteCoverage: true, withheldSecurityFindingIds: ["finding-security"] });

  // Gate linkage survives release, while the release still returns its payload to its caller.
  let released;
  await store.transact(async tx => { released = await consumeDueIntakeFindings(tx, { now: NOW }); });
  assert.equal(released.length, 3);
  assert.equal(await store.transact(tx => seal(tx, "finding-security", { security: true })), "existing");
  assert.deepEqual(await check(store), { incompleteCoverage: true, withheldSecurityFindingIds: ["finding-security"] });
  const publicSnapshot = await store.read(async tx => ({ counts: await tx.counts(), revisions: await tx.listRevisions(0, 100) }));
  assert.equal(JSON.stringify(publicSnapshot).includes("PRIVATE-CANARY"), false);

  const publicOperation = "operation-public";
  const publicRecord = finding("finding-public", { incomplete: true });
  const canonical = canonicalize(publicRecord);
  await store.transact(async tx => tx.appendRevisions([{
    sequence: (await tx.counts()).revisions + 1, recordType: "finding", subjectId: publicRecord.findingId,
    revisionId: publicRecord.revisionId, previousRevisionId: null, operationRef: publicOperation,
    sha256: sha256Hex(canonical), record: publicRecord,
  }]));
  assert.deepEqual(await store.transact(tx => inspectPrivateAdmissionFindings(tx, publicOperation, [PIN])),
    { incompleteCoverage: true, withheldSecurityFindingIds: [] });
}

test("private Finding gate on memory backend", async t => cases(t, createMemoryStore()));
test("private Finding gate on PostgreSQL 16-compatible PGlite backend", async t => {
  const client = await openPglite();
  t.after(() => client.close());
  await cases(t, await openPostgresStore({ client }));
});
