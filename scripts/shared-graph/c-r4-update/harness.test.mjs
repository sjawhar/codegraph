// Tests of the c-r4-update harness additions (INFRA-6812, plan t3s): Job sizing, output sizes, row equality,
// the SIGTERM receipt and the quick_check phase. Run: node --test scripts/shared-graph/c-r4-update/harness.test.mjs
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
import { test } from 'node:test';

const require = createRequire(import.meta.url);
const { render } = require('./render.cjs');

const template = () => ({
  apiVersion: 'batch/v1', kind: 'Job',
  metadata: { namespace: 'builds', labels: { 'theorem.dev/omp-session': '01a295ab-538d-715a-b4b0-1aa259d4aec6' }, annotations: {} },
  spec: { template: { metadata: { labels: {}, annotations: {} }, spec: {
    volumes: [{ name: 'scratch', ephemeral: { volumeClaimTemplate: { spec: { resources: { requests: {} } } } } }],
    containers: [{ name: 'build', command: ['/bin/bash', '-c'] }] } } },
});
const spec = (kind, memory, extra = {}) => ({
  kind, target: 'legion', head: 'a'.repeat(40), run: '6812-t3s-cr4-test', label: 'blg-test', session: '01a295ab-538d-715a-b4b0-1aa259d4aec6',
  title: 't', deadline: 36000, scratchGiB: 80, cpu: '4', memory, entry: '/bin/true',
  env: { CR4_SOURCE_URI: 'gs://x', ...extra }, files: {},
});

test('a base Job may take more memory than 16 GiB, so a parent build does not run out of memory', () => {
  const job = render(spec('base', '32Gi'), template());
  assert.equal(job.spec.template.spec.containers[0].resources.limits.memory, '32Gi');
  assert.equal(job.spec.template.spec.containers[0].resources.requests.memory, '32Gi');
});

test('an update Job still takes exactly 4 CPUs and 16 GiB', () => {
  const env = { CR4_UPDATE_DEADLINE: '2700', CODEGRAPH_TRACE_PARSE: '1', CODEGRAPH_TRACE_RESOLVE: '1', CODEGRAPH_TRACE_SHARED_PHASES: '1', CR4_NAMED: 'a.ts' };
  assert.throws(() => render(spec('update', '32Gi', env), template()), /16 GiB/);
  assert.equal(render(spec('update', '16Gi', env), template()).spec.template.spec.containers[0].resources.limits.memory, '16Gi');
});
