import assert from 'node:assert/strict';
import { defineCheck, expectCheckFailure } from './check-failure.mjs';

const sharedStatus = defineCheck('harness.shared-status', 'BYTE_MISMATCH');

export function assertSharedStatus(stdout, { repo, store, generation, differences }) {
  const status = JSON.parse(stdout.toString());
  const expected = { repo, store, state: 'ready', generation, mode: 'shared', differences };
  for (const [field, value] of Object.entries(expected)) {
    sharedStatus.assert(Object.is(status[field], value), { subject: field },
      `Shared status ${field}: expected ${JSON.stringify(value)}, got ${JSON.stringify(status[field])}`);
  }
}

export function checkStatusControls(stdout, expected, contentCount) {
  const status = JSON.parse(stdout.toString());
  const patch = (field, value) => Buffer.from(JSON.stringify({ ...status, [field]: value }));
  const reject = (bytes, field) => {
    const error = expectCheckFailure(() => assertSharedStatus(bytes, expected), 'BYTE_MISMATCH', { check: 'harness.shared-status' });
    assert.equal(error.detail.subject, field);
  };
  for (const [field, value] of Object.entries({
    repo: 'example.invalid/wrong/repo', store: `${expected.store}-wrong`, state: 'needs-rebase',
    generation: null, mode: 'standalone', differences: expected.differences + 1,
  })) reject(patch(field, value), field);

  // On the old binary the undercount is already present in the sampled bytes.
  const undercount = status.differences === contentCount ? stdout : patch('differences', contentCount);
  assertSharedStatus(undercount, { ...expected, differences: contentCount });
  reject(undercount, 'differences');
  console.log(`Shared status controls: rejected all six field faults; old content-only census accepted ${contentCount}, effective census found ${expected.differences}`);
}
