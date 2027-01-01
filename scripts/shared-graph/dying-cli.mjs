// Self-test helper (runbook row C26): a stand-in for a CodeGraph CLI whose `sync`
// or `init` dies the way the c-r6 Job's shared sync did. V8 prints its
// heap-exhaustion lines and the process ends by SIGABRT. Every other command runs
// the wrapped CLI unchanged.
import { writeFileSync } from 'node:fs';
import { join } from 'node:path';

const quote = value => `'${String(value).replaceAll("'", "'\\''")}'`;

// The last lines V8 printed in the c-r6 Job before the sync aborted.
const V8_FATAL = [
  '<--- Last few GCs --->',
  '[738:0x13b3f000]  1850741 ms: Mark-Compact 3901.8 (4129.5) -> 3876.1 (4100.9) MB, pooled: 18 MB, 1406.00 / 0.00 ms',
  '<--- JS stacktrace --->',
  'FATAL ERROR: Ineffective mark-compacts near heap limit Allocation failed - JavaScript heap out of memory',
];

/**
 * Writes `<dir>/dying-codegraph`: `command` (`sync` or `init`) aborts and every
 * other command runs `cli`. With `arm: 'shared'` it aborts only in an arm whose
 * XDG directory has codegraph/shared.json, which is how the CLI picks shared
 * mode; with `arm: 'any'` it aborts in every arm.
 */
export function dyingCli(dir, cli, { command, arm = 'shared' }) {
  const file = join(dir, 'dying-codegraph');
  const abort = [`printf '%s\\n' ${V8_FATAL.map(quote).join(' ')} >&2`, 'ulimit -c 0', 'kill -ABRT $$', 'exit 99'].join('; ');
  writeFileSync(file, [
    '#!/bin/sh',
    arm === 'any' ? 'dying=yes'
      : 'if [ -f "${XDG_CONFIG_HOME:-$HOME/.config}/codegraph/shared.json" ]; then dying=yes; else dying=no; fi',
    `if [ "$dying:$1" = ${quote(`yes:${command}`)} ]; then ${abort}; fi`,
    `exec ${quote(cli)} "$@"`,
    '',
  ].join('\n'), { mode: 0o700 });
  return file;
}
