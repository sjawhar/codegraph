import { writeFileSync } from 'node:fs';
import { isCheckFailure } from './check-failure.mjs';

// Each per-check part declares its stages before it runs them. A stage that
// never ran is never reported as passed: after a failure every later stage
// reads UNKNOWN, and a part that ends with a declared stage unrun fails.
const stages = {
  'c-r2': ({ historical = false }) => [
    'base-build', 'receipt-oracle-build', 'sealed-receipts', 'sealed-receipt-controls', 'unchanged-arm',
    ...(historical ? ['historical-control'] : []),
    'overlay', 'fresh-a', 'effective-status', 'fresh-b', 'oracle-status', 'row-controls', 'changed-file-edge-control',
    'fresh-rows', 'graph-rows', 'origins', 'phases', 'cli-controls', 'cli-bytes', 'public-controls', 'inputs-unchanged',
  ],
  allocation: ({ full = false, pullRequests = [] }) => [
    'base-build', 'unchanged',
    ...(full ? ['high-fan-in-census', 'fixture-thirty', 'fixture-hundred', 'fixture-high-fan-in',
      ...pullRequests.map(({ number }) => `fixture-pr-${number}`)] : []),
    'older-engine-overlay',
  ],
  'read-timing': ({ full = false }) => [
    'base-build', 'overlay', 'fresh-a', 'effective-status', 'oracle-status', 'point-plans',
    ...(full ? ['sample-roles'] : []), 'cli-bytes', 'timing', 'inputs-unchanged',
  ],
  seal: () => ['base-build', 'seal-stage-record', 'summary-tables'],
  init: () => ['instrument-qualification', 'write-limit-control', 'unchanged', 'parse-control', 'thirty',
    'incomplete-trace-control'],
};

export function declaredStages(part, options = {}) {
  return Object.hasOwn(stages, part) ? stages[part](options) : null;
}

function firstLine(error) {
  const message = String(error?.message ?? error);
  const line = message.split('\n', 1)[0];
  return line.length > 300 ? `${line.slice(0, 297)}...` : line;
}

export function stageLedger(part, declared, { log = console.log, file } = {}) {
  const ledger = declared.map(name => ({ name, status: 'UNKNOWN', reason: 'not run' }));
  let current = -1;
  const describe = ({ name, status, code, check, reason }) =>
    `${part} stage ${name}: ${status}${code ? ` ${code} ${check}` : ''}${reason ? ` (${reason})` : ''}`;
  const write = () => {
    if (file) writeFileSync(file, `${JSON.stringify({ part, stages: ledger }, null, 2)}\n`);
  };
  // A stage record keeps the peak RSS of each sync and init run in that stage.
  const measured = ({ peakRss }) => peakRss ? { peakRss } : {};
  const passCurrent = () => {
    if (current < 0 || ledger[current].status !== 'RUNNING') return;
    ledger[current] = { name: ledger[current].name, status: 'PASS', ...measured(ledger[current]) };
    log(describe(ledger[current]));
  };
  const finish = () => {
    for (const stage of ledger) if (stage.status !== 'PASS') log(describe(stage));
    write();
    return ledger.map(stage => ({ ...stage }));
  };
  return {
    enter(name) {
      const index = declared.indexOf(name);
      if (index < 0) throw new Error(`undeclared stage ${name} in ${part}`);
      if (ledger[index].status !== 'UNKNOWN' || ledger[index].reason !== 'not run') {
        throw new Error(`stage ${name} of ${part} entered twice`);
      }
      passCurrent();
      ledger[index] = { name, status: 'RUNNING' };
      current = index;
      log(`${part} stage ${name}: start`);
      write();
    },
    note(entry) {
      if (current < 0 || ledger[current].status !== 'RUNNING') return;
      ledger[current] = { ...ledger[current], peakRss: [...(ledger[current].peakRss ?? []), entry] };
      write();
    },
    complete() {
      passCurrent();
      current = -1;
      const unrun = ledger.filter(({ status }) => status !== 'PASS').map(({ name }) => name);
      const result = finish();
      if (unrun.length) throw new Error(`UNKNOWN: ${part} stages did not run: ${unrun.join(', ')}`);
      return result;
    },
    fail(error) {
      const failed = current >= 0 && ledger[current].status === 'RUNNING' ? ledger[current] : null;
      if (failed) {
        const reason = firstLine(error);
        ledger[current] = isCheckFailure(error)
          ? { name: failed.name, status: 'FAIL', code: error.code, check: error.check, reason, ...measured(failed) }
          : { name: failed.name, status: /^UNKNOWN\b/.test(String(error?.message ?? '')) ? 'UNKNOWN' : 'ERROR', reason,
            ...measured(failed) };
      }
      const blocker = failed?.name ?? 'setup';
      for (const [index, stage] of ledger.entries()) {
        if (stage.status === 'UNKNOWN' && stage.reason === 'not run' && index !== current) {
          ledger[index] = { name: stage.name, status: 'UNKNOWN', reason: `not run: ${blocker} did not pass` };
        }
      }
      current = -1;
      return finish();
    },
  };
}
