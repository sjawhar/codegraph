import assert from 'node:assert/strict';
import { defineCheck, expectCheckFailure } from './check-failure.mjs';

const sharedStatus = defineCheck('harness.shared-status', 'BYTE_MISMATCH');

function assertStatusField(status, field, expected, label) {
  sharedStatus.assert(Object.is(status[field], expected), { subject: field },
    `${label} ${field}: expected ${JSON.stringify(expected)}, got ${JSON.stringify(status[field])}`);
}

export function assertEffectiveStatusDifferences(status, fresh, label = 'Shared status') {
  assertStatusField(status, 'differences', fresh.effective.size, label);
}

export function assertSharedStatus(stdout, { repo, store, generation, differences }) {
  const status = JSON.parse(stdout.toString());
  const expected = { repo, store, state: 'ready', generation, mode: 'shared' };
  if (differences !== undefined) expected.differences = differences;
  for (const [field, value] of Object.entries(expected)) assertStatusField(status, field, value, 'Shared status');
  sharedStatus.assert(typeof status.engine === 'string' && /^[0-9a-f]{64}$/.test(status.engine), { subject: 'engine' },
    `Shared status engine: expected a SHA-256 hash, got ${JSON.stringify(status.engine)}`);
  sharedStatus.assert(Number.isSafeInteger(status.publicationRevision) && status.publicationRevision > 0,
    { subject: 'publicationRevision' },
    `Shared status publicationRevision: expected a positive integer, got ${JSON.stringify(status.publicationRevision)}`);
  return status;
}

export function assertEffectiveSharedStatus(stdout, expected, census) {
  const status = assertSharedStatus(stdout, expected);
  assertEffectiveStatusDifferences(status, census);
}

export function checkStatusControls(stdout, expected, census) {
  const status = JSON.parse(stdout.toString());
  const contentCount = census.content.size;
  const effectiveCount = census.effective.size;
  assert(contentCount < effectiveCount, 'UNKNOWN: status control has no signature-only difference');
  const patch = (field, value) => Buffer.from(JSON.stringify({ ...status, [field]: value }));
  const reject = (bytes, field) => {
    const error = expectCheckFailure(() => assertEffectiveSharedStatus(bytes, expected, census),
      'BYTE_MISMATCH', { check: 'harness.shared-status' });
    assert.equal(error.detail.subject, field);
  };
  for (const [field, value] of Object.entries({
    repo: 'example.invalid/wrong/repo', store: `${expected.store}-wrong`, state: 'needs-rebase',
    generation: null, mode: 'standalone', differences: effectiveCount + 1,
  })) reject(patch(field, value), field);

  // On the old binary the undercount is already present in the sampled bytes.
  const undercount = status.differences === contentCount ? stdout : patch('differences', contentCount);
  assertSharedStatus(undercount, { ...expected, differences: contentCount });
  reject(undercount, 'differences');
  console.log(`Shared status controls: rejected all six field faults; old content-only census accepted ${contentCount}, effective census found ${effectiveCount}`);
}
