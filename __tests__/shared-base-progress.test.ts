import { spawn } from 'node:child_process';
import { once } from 'node:events';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { expect, it } from 'vitest';

function childSource(directory: string, waitForObserver: boolean): string {
  return `
    import { existsSync, writeFileSync } from 'node:fs';
    import { openBaseBuildProgress } from ${JSON.stringify(new URL('../src/shared/base-build-progress.ts', import.meta.url).href)};
    const gate = ${JSON.stringify(path.join(directory, 'release'))};
    const returned = ${JSON.stringify(path.join(directory, 'returned'))};
    const finish = openBaseBuildProgress()?.('producer-seal');
    if (${waitForObserver}) {
      const limit = Date.now() + 12_000;
      const wait = new Int32Array(new SharedArrayBuffer(4));
      while (!existsSync(gate)) {
        if (Date.now() > limit) throw Error('no live stage entry arrived');
        Atomics.wait(wait, 0, 0, 50);
      }
    }
    writeFileSync(returned, '');
    finish?.();
  `;
}

it.each([true, false])('emits a base stage entry before synchronous work returns (trace enabled: %s)', async (enabled) => {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'codegraph-base-progress-'));
  try {
    const child = spawn(process.execPath, ['--experimental-strip-types', '--input-type=module', '-e', childSource(directory, enabled)], {
      env: { ...process.env, CODEGRAPH_TRACE_REFERENCE_WITNESS: enabled ? '1' : '0' },
      stdio: ['ignore', 'ignore', 'pipe'],
    });
    let observedBeforeReturn = false;
    let stderr = '';
    const prefix = '[base-build-progress] ';
    child.stderr.setEncoding('utf8');
    child.stderr.on('data', (chunk: string) => {
      stderr += chunk;
      if (enabled && !observedBeforeReturn && stderr.includes(`${prefix}{"stage":"producer-seal","event":"start"}`)) {
        observedBeforeReturn = !fs.existsSync(path.join(directory, 'returned'));
        fs.writeFileSync(path.join(directory, 'release'), '');
      }
    });
    const [code] = await once(child, 'close');
    expect(code, stderr).toBe(0);
    expect(fs.existsSync(path.join(directory, 'returned'))).toBe(true);
    const events = stderr.split('\n').filter(line => line.startsWith(prefix)).map(line => JSON.parse(line.slice(prefix.length)));
    if (enabled) {
      expect(observedBeforeReturn).toBe(true);
      expect(events).toEqual([{ stage: 'producer-seal', event: 'start' },
        { stage: 'producer-seal', event: 'done', wallMs: expect.any(Number) }]);
    } else {
      expect(events).toEqual([]);
    }
  } finally { fs.rmSync(directory, { recursive: true, force: true }); }
}, 20_000);
